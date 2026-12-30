#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import react from "@vitejs/plugin-react";
import { createServer as createViteServer } from "vite";
import { emailChangeStatusText } from "./change-email.mjs";
import { createCredentialStore } from "./credential-store.mjs";
import { createEmailPool } from "./email-pool.mjs";
import { createSmsPool } from "./sms-pool.mjs";
import { createAutoProxyStore, fallback711Region } from "./auto-proxy.mjs";
import { changeEmailWithSavedSession, createSessionKeepalive } from "./session-keepalive.mjs";
import {
  fetchMailboxOtpCandidates,
  filterMailboxOtpCandidatesByRequestTime,
  validateMailApiUrl,
} from "./mail-otp.mjs";
import { createSmsProvider, publicSmsProviderDefinitions } from "./sms-providers.mjs";
import {
  claimGptpluschCdk,
  deleteGptpluschSession,
  loadGptpluschSession,
  normalizeGptpluschCdk,
  saveGptpluschSession,
} from "./gptplusch-sms.mjs";
import { DirectTlsProfileProbe, proxySupportsSessionRotation } from "./tls-transport.mjs";
import {
  DEFAULT_HALFPRICE_MAX_ACTIVE_JOBS,
  DEFAULT_IDLE_BORROW_SLOTS,
  DEFAULT_NURTURE_MAX_ACTIVE_JOBS,
  DEFAULT_TASKS_MAX_ACTIVE_JOBS,
  getLaneConcurrencyState,
  getLaneQueuePosition,
  jobConcurrencyLane,
  selectQueuedJobsToStart,
} from "./task-concurrency.mjs";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4399;
const TASKS_MAX_ACTIVE_JOBS = readIntegerEnv(
  "TOSUB2_TASKS_MAX_ACTIVE_JOBS",
  readIntegerEnv("TOSUB2_POOL_MAX_ACTIVE_JOBS", DEFAULT_TASKS_MAX_ACTIVE_JOBS, 1),
  1,
);
const NURTURE_MAX_ACTIVE_JOBS = readIntegerEnv(
  "TOSUB2_NURTURE_MAX_ACTIVE_JOBS",
  readIntegerEnv("TOSUB2_NON_POOL_MAX_ACTIVE_JOBS", DEFAULT_NURTURE_MAX_ACTIVE_JOBS, 1),
  1,
);
const HALFPRICE_MAX_ACTIVE_JOBS = readIntegerEnv(
  "TOSUB2_HALFPRICE_MAX_ACTIVE_JOBS",
  DEFAULT_HALFPRICE_MAX_ACTIVE_JOBS,
  1,
);
const IDLE_BORROW_SLOTS = readIntegerEnv("TOSUB2_IDLE_BORROW_SLOTS", DEFAULT_IDLE_BORROW_SLOTS, 0);
const DEFAULT_TLS_PROFILE = "chrome146";
const MAX_BATCH_JOBS = 500;
const MAX_PROXY_RISK_RETRIES = 10;
const MAX_PROXY_CONNECTION_FAILURES = 20;
const PROXY_CONNECTION_RETRY_BASE_MS = Math.max(1, Number(process.env.PROXY_CONNECTION_RETRY_BASE_MS || 1_000));
const PROXY_CONNECTION_RETRY_MAX_MS = 15_000;
const PAGE_SIZE = 20;
const MAX_LOG_CHARS = 80_000;
const JOB_META_FILENAME = "job-meta.json";
const LOGIN_CHECKPOINT_FILENAME = "login-checkpoint.json";
const TOTP_SETUP_RESULT_FILENAME = "totp-setup-result.json";
const PASSWORD_ADD_RESULT_FILENAME = "password-add-result.json";
const EMAIL_CHANGE_RESULT_FILENAME = "email-change-result.json";
const SMS_SESSION_FILENAME = "sms-session.json";
const SUB2API_MONITOR_FILENAME = "sub2api-monitor.json";
const SUB2API_MONITOR_INTERVAL_MS = readDurationEnv("SUB2API_MONITOR_INTERVAL_MS", 5 * 60_000, 1_000);
const SUB2API_AUTO_REPAIR_COOLDOWN_MS = readDurationEnv("SUB2API_AUTO_REPAIR_COOLDOWN_MS", 5 * 60_000, 0);
const MAIL_POLL_INTERVAL_MS = 2_500;
const MAIL_POLL_TIMEOUT_MS = 10 * 60_000;
const MAX_MAIL_REQUEST_BODY_BYTES = 64 * 1024;
const MAX_MAIL_REQUEST_HEADERS = 64;
const FORBIDDEN_MAIL_REQUEST_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const SMS_POLL_INTERVAL_MS = Number(process.env.SMS_POLL_INTERVAL_MS || process.env.LUBAN_SMS_POLL_INTERVAL_MS || 3_000);
const SMS_POLL_TIMEOUT_MS = Number(process.env.SMS_POLL_TIMEOUT_MS || process.env.LUBAN_SMS_POLL_TIMEOUT_MS || 10 * 60_000);
const MAX_SMS_SWITCHES_PER_CDK = 2;
const rawCsSwitchCooldown = process.env.GPTPLUSCH_CS_SWITCH_COOLDOWN_MS;
const GPTPLUSCH_CS_SWITCH_COOLDOWN_MS = rawCsSwitchCooldown !== undefined && rawCsSwitchCooldown !== "" && Number.isFinite(Number(rawCsSwitchCooldown))
  ? Math.max(0, Number(rawCsSwitchCooldown))
  : 60_000;
const SMS_PROVIDER = process.env.TOSUB2_SMS_PROVIDER || (process.env.TOSUB2_SMS688_AUTO === "false" ? "manual" : "gptplusch");
if (!["gptplusch", "sms688", "manual"].includes(SMS_PROVIDER)) throw new Error("TOSUB2_SMS_PROVIDER 必须为 gptplusch、sms688 或 manual");
const SMS688_AUTO = SMS_PROVIDER === "sms688";
const GPTPLUSCH_SMS_AUTO = SMS_PROVIDER === "gptplusch";
const SMS_AUTO = SMS688_AUTO || GPTPLUSCH_SMS_AUTO;
const SMS_AUTO_NAME = GPTPLUSCH_SMS_AUTO ? "自动接码" : "SMS688";
const SMS688_API_KEY = SMS688_AUTO
  ? String(process.env.SMS688_API_KEY || await fs.readFile(process.env.SMS688_API_KEY_FILE || "/run/secrets/sms688-api-key", "utf8").catch(() => "")).trim()
  : "";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = path.join(TOOL_ROOT, "web");
const PROTOCOL_SCRIPT = path.resolve(process.env.ONBOARDING_PROTOCOL_SCRIPT || path.join(__dirname, "protocol-login.mjs"));
const WORKSPACE_ROOT = TOOL_ROOT;
const OUTPUT_ROOT = path.resolve(
  process.env.ONBOARDING_OUTPUT_ROOT || path.join(WORKSPACE_ROOT, "tmp", "chatgpt-onboarding-console"),
);
const SUB2API_MONITOR_PATH = path.join(OUTPUT_ROOT, SUB2API_MONITOR_FILENAME);
const credentialStore = createCredentialStore();
const emailPool = createEmailPool({ filePath: path.join(OUTPUT_ROOT, "email-pool.json") });
const smsPool = createSmsPool({ filePath: path.join(OUTPUT_ROOT, "sms-pool.enc"), claimsDirectory: path.join(OUTPUT_ROOT, "sms-cards") });
const autoProxy = createAutoProxyStore({ filePath: path.join(OUTPUT_ROOT, "auto-proxy.enc") });
const consoleToken = crypto.randomBytes(24).toString("base64url");
const INACTIVE_JOB_STATUSES = new Set(["queued", "completed", "failed", "reauth_required", "resume_available", "canceled"]);
let externalBlockedJobIdsProvider = null;

function getExternalBlockedJobIds() {
  if (typeof externalBlockedJobIdsProvider !== "function") return new Set();
  try {
    const ids = externalBlockedJobIdsProvider();
    return ids instanceof Set ? ids : new Set(Array.isArray(ids) ? ids : []);
  } catch {
    return new Set();
  }
}

function jobSortTimestamp(job) {
  return Date.parse(job.lastOperationAt || job.createdAt) || 0;
}

function jobBatchKeyOf(job) {
  if (!job?.skipPool && !job?.sessionOnly) return "";
  if (typeof job.localBatchId === "string" && job.localBatchId) return job.localBatchId;
  if (Number.isInteger(job.localBatchColor) && job.localBatchColor >= 0 && job.localBatchColor < LOCAL_BATCH_COLOR_COUNT) {
    return `color-${job.localBatchColor}`;
  }
  return "";
}

function normalizeNurtureTags(value) {
  const rawList = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,，\n]+/)
      : [];
  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    const tag = String(item || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 24);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
    if (result.length >= 12) break;
  }
  return result;
}

function isJobExported(job) {
  return Boolean(job?.exportedAt || (Array.isArray(job?.nurtureTags) && job.nurtureTags.includes("已导出")));
}

function isJobAlive(job, blockedSet) {
  if (!job) return false;
  if (job.nurture) {
    const status = job.nurtureStatus || (job.sessionReady ? "alive" : "pending");
    return status === "alive" && !blockedSet.has(job.id);
  }
  return job.status === "completed" && !blockedSet.has(job.id);
}

function isJobDead(job, blockedSet) {
  if (!job) return false;
  if (blockedSet.has(job.id)) return true;
  if (job.nurture) {
    return job.nurtureStatus === "expired" || job.status === "failed";
  }
  return job.status === "failed" || job.status === "reauth_required";
}

function computeNurtureTagSummary(rows) {
  const counts = new Map();
  for (const job of rows) {
    for (const tag of Array.isArray(job.nurtureTags) ? job.nurtureTags : []) {
      const entry = counts.get(tag) || { tag, count: 0 };
      entry.count += 1;
      counts.set(tag, entry);
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-CN"));
}

function computeRecentBatchGroups(rows, limit = LOCAL_BATCH_COLOR_COUNT) {
  const map = new Map();
  for (const job of rows) {
    const key = jobBatchKeyOf(job);
    if (!key) continue;
    const color = Number.isInteger(job.localBatchColor) && job.localBatchColor >= 0 && job.localBatchColor < LOCAL_BATCH_COLOR_COUNT
      ? job.localBatchColor
      : 0;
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

const jobs = new Map();
const sessionKeepalive = createSessionKeepalive({
  jobs,
  autoProxy,
  reloginJob: (job) => forceReloginJob(job, {}),
  saveJobMetadata,
  touch,
  appendJobLog,
  intervalMs: readIntegerEnv("TOSUB2_NURTURE_KEEPALIVE_MS", 60 * 60_000, 60_000),
});
const deletedJobIds = new Set();
const customSmsPoolPositions = new Map();
const emailJobLocks = new Map();
let outputSyncPromise = null;
let lastOutputSyncAt = 0;
let shuttingDown = false;
let queueSchedulingPaused = false;
let shutdownPromise = null;
const LOCAL_BATCH_COLOR_COUNT = 7;
let nextLocalBatchColor = 0;
let localBatchColorInitialized = false;
let sub2ApiMonitorConfig = null;
let sub2ApiMonitorTimer = null;
let sub2ApiMonitorPromise = null;
let mailRequestConfig = { method: "GET", url: null, headers: {} };
const sub2ApiRequestControllers = new Set();
const sub2ApiRequestPromises = new Set();
const sub2ApiAutoRepairPromises = new Set();
const directTlsProfileProbe = new DirectTlsProfileProbe({
  explicitProfile: process.env.TOSUB2_TLS_PROFILE,
  validationUrl: `${String(process.env.CHATGPT_BASE || "https://chatgpt.com").replace(/\/$/, "")}/`,
});
const sub2ApiMonitorState = {
  running: false,
  lastCheckAt: null,
  nextCheckAt: null,
  lastError: null,
  lastResult: null,
};

const hostArg = process.argv.find((item) => item.startsWith("--host="));
const hostIndex = process.argv.indexOf("--host");
const requestedHost = String(
  hostArg?.slice("--host=".length)
    || (hostIndex >= 0 ? process.argv[hostIndex + 1] : "")
    || process.env.ONBOARDING_HOST
    || DEFAULT_HOST,
).trim();
const portArg = process.argv.find((item) => item.startsWith("--port="));
const portIndex = process.argv.indexOf("--port");
const requestedPort = Number(
  portArg?.slice("--port=".length) || (portIndex >= 0 ? process.argv[portIndex + 1] : "") || DEFAULT_PORT,
);
const hmrPort = requestedPort <= 45_535 ? requestedPort + 20_000 : requestedPort - 20_000;

if (!requestedHost || requestedHost.startsWith("--")) {
  throw new Error("--host must be a valid hostname or IP address");
}

if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
  throw new Error("--port must be an integer between 1 and 65535");
}

await fs.mkdir(OUTPUT_ROOT, { recursive: true });
await autoProxy.load();
await loadSub2ApiMonitorConfiguration();
if (GPTPLUSCH_SMS_AUTO) await smsPool.recover();
await syncCompletedOutputs(true);
sessionKeepalive.start();
scheduleQueuedJobs();
scheduleSub2ApiMonitor();

const vite = await createViteServer({
  root: WEB_ROOT,
  configFile: false,
  appType: "spa",
  plugins: [react()],
  server: {
    middlewareMode: true,
    hmr: { port: hmrPort, clientPort: hmrPort },
  },
});

const server = http.createServer(async (req, res) => {
  try {
    enforceUtf8ContentType(res);
    const requestUrl = new URL(req.url || "/", `http://${req.headers.host || `${requestedHost}:${requestedPort}`}`);
    if (requestUrl.pathname.startsWith("/api/")) {
      await handleApi(req, res, requestUrl);
      return;
    }
    vite.middlewares(req, res, (error) => {
      if (error) sendJson(res, 500, { error: error.message || "Page rendering failed" });
    });
  } catch (error) {
    sendJson(res, error.status || 500, { error: error.message || "Internal server error" });
  }
});

function enforceUtf8ContentType(res) {
  const setHeader = res.setHeader;
  res.setHeader = function setUtf8Header(name, value) {
    if (String(name).toLowerCase() === "content-type") {
      value = addUtf8Charset(value);
    }
    return setHeader.call(this, name, value);
  };
}

function addUtf8Charset(value) {
  if (typeof value !== "string" || /;\s*charset=/i.test(value)) return value;
  if (/^(?:text\/(?:html|css|javascript|plain)|application\/(?:javascript|json))(?:\s*;|$)/i.test(value)) {
    return `${value}; charset=utf-8`;
  }
  return value;
}

server.listen(requestedPort, requestedHost, () => {
  const urls = getConsoleUrls(requestedHost, requestedPort);
  console.log(`[ok] ChatGPT onboarding console: ${urls[0]}`);
  for (const url of urls.slice(1)) console.log(`[ok] LAN access: ${url}`);
  console.log(`[info] Output directory: ${OUTPUT_ROOT}`);
  if (isWildcardHost(requestedHost)) {
    console.log("[note] LAN access is enabled without authentication. Keep downloaded OAuth files private.");
  } else {
    console.log("[note] This server only listens on the configured host. Keep downloaded OAuth files private.");
  }
});

function isWildcardHost(host) {
  return host === "0.0.0.0" || host === "::";
}

function getConsoleUrls(host, port) {
  if (!isWildcardHost(host)) return [`http://${host}:${port}`];
  const addresses = Object.values(os.networkInterfaces())
    .flatMap((entries) => entries || [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);
  return [
    `http://127.0.0.1:${port}`,
    ...[...new Set(addresses)].map((address) => `http://${address}:${port}`),
  ];
}

const GIFT_MAIL_TIMEOUT_MS = 15_000;
const GIFT_MAIL_CACHE_TTL_MS = 8_000;
const giftMailInFlight = new Map();
const giftMailCache = new Map();

function isStreamingMailApiUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    return /\/public-mailbox\/code(?:\/|$)/i.test(parsed.pathname) || parsed.searchParams.get("stream") === "1";
  } catch {
    return false;
  }
}

async function fetchGiftMailUpstream(mailApiUrl, mailRequestBody) {
  const hasBody = Boolean(mailRequestBody && String(mailRequestBody).trim());
  const headers = {
    accept: "application/json, text/plain, */*",
    "user-agent": "Mozilla/5.0 ChatGPT-Onboarding-Console/1.0",
    ...(hasBody ? { "content-type": "application/json" } : {}),
  };
  try {
    const upstream = await fetch(mailApiUrl, {
      method: hasBody ? "POST" : "GET",
      headers,
      body: hasBody ? mailRequestBody : undefined,
      redirect: "follow",
      signal: AbortSignal.timeout(GIFT_MAIL_TIMEOUT_MS),
    });
    const raw = (await upstream.text()).slice(0, 200_000);
    if (upstream.ok) {
      return { ok: true, contentType: upstream.headers.get("content-type") || "", raw };
    }
    return { ok: false, error: "该临时邮箱已失效" };
  } catch {
    return { ok: false, error: "该临时邮箱已失效" };
  }
}

async function handleApi(req, res, requestUrl) {
  if (req.method === "GET" && requestUrl.pathname === "/api/bootstrap") {
    sendJson(res, 200, {
      token: consoleToken,
      features: {
        retry: true,
        regenerate: true,
        phoneContext: true,
        batchDownload: true,
        bulkActions: true,
        pagination: true,
        uniqueEmail: true,
        smsProviders: publicSmsProviderDefinitions(),
        sms688Automatic: SMS688_AUTO,
        gptpluschSmsAutomatic: GPTPLUSCH_SMS_AUTO,
        smsCdkPool: GPTPLUSCH_SMS_AUTO,
        queue: true,
        sourceExport: true,
        cancelAll: true,
        sub2apiUpload: true,
        sub2apiMonitor: true,
        tlsFingerprint: true,
        totpSetup: true,
        passwordAdd: true,
        nurture: true,
        emailChange: true,
        forceRelogin: true,
        autoProxy: true,
      },
    });
    return;
  }

  const giftMatch = requestUrl.pathname.match(/^\/api\/gift\/([A-Za-z0-9_-]{32,64})(\/mail)?$/);
  if (req.method === "GET" && giftMatch) {
    const requestedToken = giftMatch[1];
    const isMailRelay = Boolean(giftMatch[2]);
    const requestedBuf = Buffer.from(requestedToken, "utf8");
    let matchedJob = null;
    for (const candidate of jobs.values()) {
      if (candidate.deleted || !candidate.shareToken) continue;
      const candidateBuf = Buffer.from(candidate.shareToken, "utf8");
      if (candidateBuf.length === requestedBuf.length && crypto.timingSafeEqual(candidateBuf, requestedBuf)) {
        matchedJob = candidate;
        break;
      }
    }
    if (!matchedJob) {
      sendJson(res, 404, { error: "礼品卡不存在或已失效" }, { "cache-control": "no-store" });
      return;
    }
    if (isMailRelay) {
      if (!matchedJob.mailApiUrl || isStreamingMailApiUrl(matchedJob.mailApiUrl)) {
        sendJson(res, 200, { ok: true, empty: true, raw: "" }, { "cache-control": "no-store" });
        return;
      }
      const cacheKey = matchedJob.shareToken;
      const forceFresh = requestUrl.searchParams.get("fresh") === "1";
      const cached = !forceFresh ? giftMailCache.get(cacheKey) : null;
      if (cached && Date.now() - cached.at < GIFT_MAIL_CACHE_TTL_MS) {
        sendJson(res, 200, cached.payload, { "cache-control": "no-store" });
        return;
      }
      let pending = giftMailInFlight.get(cacheKey);
      if (!pending) {
        pending = fetchGiftMailUpstream(matchedJob.mailApiUrl, matchedJob.mailRequestBody)
          .finally(() => { giftMailInFlight.delete(cacheKey); });
        giftMailInFlight.set(cacheKey, pending);
      }
      const result = await pending;
      if (!result.ok) {
        sendJson(res, 200, { ok: false, expired: true, error: result.error || "该临时邮箱已失效" }, { "cache-control": "no-store" });
        return;
      }
      const payload = { ok: true, contentType: result.contentType, raw: result.raw };
      giftMailCache.set(cacheKey, { at: Date.now(), payload });
      if (giftMailCache.size > 256) {
        const oldest = giftMailCache.keys().next().value;
        if (oldest) giftMailCache.delete(oldest);
      }
      sendJson(res, 200, payload, { "cache-control": "no-store" });
      return;
    }
    let password = matchedJob.password || "";
    let totpSecret = matchedJob.totpSecret || "";
    if ((!password && matchedJob.hasPasswordCredential) || (!totpSecret && matchedJob.hasTotpCredential)) {
      const stored = await loadStoredLoginCredentials(matchedJob.email).catch(() => ({}));
      password ||= stored.password || "";
      totpSecret ||= stored.totpSecret || "";
    }
    const sub = matchedJob.nurtureSubscription || null;
    const eligiblePromo = sub?.eligiblePromo || null;
    let promoLabel = "";
    if (eligiblePromo?.durationPeriods) {
      const unit = eligiblePromo.durationPeriod === "month" ? "个月" : eligiblePromo.durationPeriod === "year" ? "年" : "期";
      promoLabel = `${eligiblePromo.durationPeriods} ${unit}正价账号`;
    } else if (eligiblePromo?.id) {
      const m = String(eligiblePromo.id).match(/(\d+)[-_]?month/i);
      promoLabel = m ? `${m[1]} 个月正价账号` : "Plus 正价账号";
    } else if (matchedJob.halfPriceMode || sub?.isHalfPrice) {
      promoLabel = "Plus 正价账号";
    } else if (String(sub?.planType || "").toLowerCase() === "pro") {
      promoLabel = "ChatGPT Pro 账号";
    } else if (String(sub?.planType || "").toLowerCase() === "plus") {
      promoLabel = "ChatGPT Plus 账号";
    } else {
      promoLabel = "ChatGPT 专属账号";
    }
    const externalStreamMail = Boolean(matchedJob.mailApiUrl && isStreamingMailApiUrl(matchedJob.mailApiUrl));
    const proxyCountry = normalizeProxyCountry(matchedJob.shareProxyCountry) || resolveJobProxyCountry(matchedJob) || null;
    sendJson(res, 200, {
      email: matchedJob.email,
      password,
      totpSecret,
      hasMailbox: Boolean(matchedJob.mailApiUrl),
      mailMode: matchedJob.mailApiUrl ? (externalStreamMail ? "external" : "inbox") : null,
      externalMailUrl: externalStreamMail ? matchedJob.mailApiUrl : null,
      promoLabel,
      isHalfPrice: Boolean(sub?.isHalfPrice),
      planType: sub?.planType || "free",
      used: Boolean(matchedJob.halfPriceUsed),
      proxyCountry,
      createdAt: matchedJob.shareCreatedAt || matchedJob.createdAt,
    }, { "cache-control": "no-store" });
    return;
  }

  if (req.headers["x-console-token"] !== consoleToken) {
    sendJson(res, 403, { error: "Invalid console token" });
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/api/auto-proxy") {
    sendJson(res, 200, await autoProxy.summary());
    return;
  }
  if (req.method === "POST" && requestUrl.pathname === "/api/auto-proxy") {
    const body = await readJson(req);
    try {
      sendJson(res, 200, await autoProxy.save(body));
    } catch (error) {
      throw httpError(400, error.message);
    }
    return;
  }
  if (req.method === "POST" && requestUrl.pathname === "/api/auto-proxy/clear") {
    sendJson(res, 200, await autoProxy.clear());
    return;
  }

  if (GPTPLUSCH_SMS_AUTO && req.method === "GET" && requestUrl.pathname === "/api/sms-pool") {
    sendJson(res, 200, await smsPool.summary());
    return;
  }
  if (GPTPLUSCH_SMS_AUTO && req.method === "POST" && requestUrl.pathname === "/api/sms-pool/import") {
    const body = await readJson(req);
    const result = await smsPool.importText(body.text);
    for (const job of jobs.values()) {
      if (job.status === "phone" && ["idle", "pool_empty"].includes(job.smsStatus)) void acquirePoolNumber(job);
    }
    sendJson(res, 200, result);
    return;
  }
  if (GPTPLUSCH_SMS_AUTO && req.method === "POST" && requestUrl.pathname === "/api/sms-pool/delete") {
    const body = await readJson(req);
    try {
      const result = await smsPool.remove(body.ids);
      sendJson(res, 200, result);
    } catch (error) {
      throw httpError(400, error.message);
    }
    return;
  }
  if (GPTPLUSCH_SMS_AUTO && req.method === "POST" && requestUrl.pathname === "/api/sms-pool/extract") {
    const body = await readJson(req);
    try {
      const result = await smsPool.extract(body.count, body.mode || "mark_used");
      sendJson(res, 200, result);
    } catch (error) {
      throw httpError(400, error.message);
    }
    return;
  }
  if (req.method === "GET" && requestUrl.pathname === "/api/email-pool") {
    sendJson(res, 200, await emailPool.summary());
    return;
  }
  if (req.method === "POST" && requestUrl.pathname === "/api/email-pool/use") {
    const body = await readJson(req);
    const email = String(body.email || "").trim();
    if (!isEmail(email)) throw httpError(400, "请选择有效的邮箱");
    try {
      sendJson(res, 200, await emailPool.use(email));
    } catch (error) {
      throw httpError(409, `${email}：${error.message}`);
    }
    return;
  }
  if (req.method === "POST" && requestUrl.pathname === "/api/email-pool/pickup") {
    const body = await readJson(req);
    const email = String(body.email || "").trim();
    if (!isEmail(email)) throw httpError(400, "请选择有效的邮箱后取件");
    try {
      sendJson(res, 200, { url: await emailPool.pickupUrl(email) });
    } catch (error) {
      throw httpError(409, `${email}：${error.message}`);
    }
    return;
  }
  if (req.method === "POST" && requestUrl.pathname === "/api/email-pool/import") {
    const body = await readJson(req);
    try {
      sendJson(res, 200, await emailPool.importText(body.text, body.provider, body.tier));
    } catch (error) {
      throw httpError(400, error.message || "邮箱池导入失败");
    }
    return;
  }
  if (req.method === "POST" && requestUrl.pathname === "/api/email-pool/delete") {
    const body = await readJson(req);
    try {
      sendJson(res, 200, await emailPool.remove(body.emails));
    } catch (error) {
      throw httpError(409, error.message || "邮箱池删除失败");
    }
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/api/jobs") {
    const requestedPage = Math.max(1, Number.parseInt(requestUrl.searchParams.get("page") || "1", 10) || 1);
    const idsParam = requestUrl.searchParams.get("ids");
    await sendJobsPage(res, requestedPage, {
      query: requestUrl.searchParams.get("query") || "",
      range: requestUrl.searchParams.get("range") || "all",
      status: requestUrl.searchParams.get("status") || "",
      nurtureStatus: requestUrl.searchParams.get("nurtureStatus") || "",
      tag: requestUrl.searchParams.get("tag") || "",
      exportState: requestUrl.searchParams.get("exportState") || "",
      health: requestUrl.searchParams.get("health") || "",
      promoFilter: requestUrl.searchParams.get("promoFilter") || "",
      usedFilter: requestUrl.searchParams.get("usedFilter") || "",
      renamedFilter: requestUrl.searchParams.get("renamedFilter") || "",
      category: requestUrl.searchParams.get("category") || "all",
      batchKey: requestUrl.searchParams.get("batchKey") || "",
      sort: requestUrl.searchParams.get("sort") || "",
      ids: idsParam ? idsParam.split(",").map((v) => v.trim()).filter(Boolean).slice(0, 200) : null,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/query") {
    const body = await readJson(req);
    const requestedPage = Math.max(1, Number.parseInt(body.page || "1", 10) || 1);
    const hasFilterFields = ["query", "range", "status", "category", "batchKey", "ids", "blockedIds"].some((key) => Object.hasOwn(body, key));
    const emailFilter = Object.hasOwn(body, "emails") && (Array.isArray(body.emails) && body.emails.length > 0 || !hasFilterFields)
      ? normalizeEmailFilter(body.emails)
      : null;
    await sendJobsPage(res, requestedPage, {
      emailFilter,
      query: typeof body.query === "string" ? body.query : "",
      range: typeof body.range === "string" ? body.range : "all",
      status: typeof body.status === "string" ? body.status : "",
      nurtureStatus: typeof body.nurtureStatus === "string" ? body.nurtureStatus : "",
      tag: typeof body.tag === "string" ? body.tag : "",
      exportState: typeof body.exportState === "string" ? body.exportState : "",
      health: typeof body.health === "string" ? body.health : "",
      promoFilter: typeof body.promoFilter === "string" ? body.promoFilter : "",
      usedFilter: typeof body.usedFilter === "string" ? body.usedFilter : "",
      renamedFilter: typeof body.renamedFilter === "string" ? body.renamedFilter : "",
      category: typeof body.category === "string" ? body.category : "all",
      batchKey: typeof body.batchKey === "string" ? body.batchKey : "",
      sort: typeof body.sort === "string" ? body.sort : "",
      ids: Array.isArray(body.ids) ? body.ids.map((v) => String(v || "").trim()).filter(Boolean).slice(0, 200) : null,
      blockedIds: Array.isArray(body.blockedIds) ? body.blockedIds.map((v) => String(v || "").trim()).filter(Boolean) : null,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/mail-request-config") {
    const body = await readJson(req);
    mailRequestConfig = normalizeMailRequestConfig(body.config);
    sendJson(res, 200, {
      config: {
        method: mailRequestConfig.method,
        urlConfigured: Boolean(mailRequestConfig.url),
        headerCount: Object.keys(mailRequestConfig.headers).length,
      },
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs") {
    const body = await readJson(req);
    const email = String(body.email || "").trim();
    if (!isEmail(email)) {
      sendJson(res, 400, { error: "Please enter a valid email address" });
      return;
    }
    const hasCredentialUpdate = ["password", "mailApiUrl", "mailRequestBody", "totpSecret"].some((key) => Object.hasOwn(body, key));
    const credentials = normalizeLoginCredentials(body);
    const hasProxyUpdate = Object.hasOwn(body, "proxyUrl");
    const proxyUrl = hasProxyUpdate ? normalizeProxyUrl(body.proxyUrl) : null;
    const result = await withEmailJobLock(email, async () => {
      const existing = findJobByEmail(email);
      if (existing) {
        if (hasCredentialUpdate) await updateJobCredentials(existing, credentials, { proxyUrl, hasProxyUpdate });
        else if (hasProxyUpdate) await updateJobProxy(existing, proxyUrl);
        return { job: existing, created: false, updated: hasCredentialUpdate || hasProxyUpdate };
      }
      return { job: await startJob(email, credentials, proxyUrl, await readPoolOptions(body)), created: true, updated: false };
    });
    sendJson(res, result.created ? 201 : 200, { ...result, job: publicJob(result.job) });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/batch") {
    const body = await readJson(req);
    const entries = parseBatchEntries(body.text, mailRequestConfig);
    const proxyUrl = normalizeProxyUrl(body.proxyUrl);
    if (body.skipPool !== undefined && typeof body.skipPool !== "boolean") throw httpError(400, "不导入到号池选项必须为布尔值");
    if (body.sessionOnly !== undefined && typeof body.sessionOnly !== "boolean") throw httpError(400, "仅获取 Session 选项必须为布尔值");
    if (body.nurture !== undefined && typeof body.nurture !== "boolean") throw httpError(400, "养号模式选项必须为布尔值");
    if (body.halfPriceMode !== undefined && typeof body.halfPriceMode !== "boolean") throw httpError(400, "半价账号模式选项必须为布尔值");
    if (body.halfPriceCheckOnly !== undefined && typeof body.halfPriceCheckOnly !== "boolean") throw httpError(400, "仅查验半价资格选项必须为布尔值");
    if (body.autoChangeEmail !== undefined && typeof body.autoChangeEmail !== "boolean") throw httpError(400, "自动换绑邮箱选项必须为布尔值");
    if (body.clearOtherSessions !== undefined && typeof body.clearOtherSessions !== "boolean") throw httpError(400, "清空其他会话选项必须为布尔值");
    if (body.nurtureAuthorize !== undefined && typeof body.nurtureAuthorize !== "boolean") throw httpError(400, "养号自动授权选项必须为布尔值");
    const halfPriceMode = body.halfPriceMode === true;
    const halfPriceCheckOnly = halfPriceMode && body.halfPriceCheckOnly === true;
    const nurture = halfPriceMode || body.nurture === true;
    const autoChangeEmail = halfPriceMode && !halfPriceCheckOnly && body.autoChangeEmail !== false;
    const autoChangeEmailTier = body.autoChangeEmailTier === "long" ? "long" : "temp";
    const clearOtherSessions = nurture && !halfPriceMode && body.clearOtherSessions === true;
    const nurtureAuthorize = nurture && !halfPriceMode && body.nurtureAuthorize === true;
    const nurtureTags = nurture ? normalizeNurtureTags(body.nurtureTags) : [];
    const skipPool = nurture ? true : body.skipPool === true;
    const sessionOnly = nurture ? true : body.sessionOnly === true;
    if (!nurture && skipPool && sessionOnly) throw httpError(400, "仅获取 Session 与不导入到号池不能同时勾选");
    const checkMode = (existing) => {
      if (existing && (Boolean(existing.nurture) !== nurture || Boolean(existing.skipPool) !== skipPool || Boolean(existing.sessionOnly) !== sessionOnly)) {
        throw httpError(409, `${existing.email} 已有任务的授权模式不同，请从本批移除此邮箱，或使用与原任务相同的选项`);
      }
    };
    entries.forEach((entry) => checkMode(findJobByEmail(entry.email)));
    const poolOptions = await readPoolOptions(body);
    const hasNewLocalEntry = (nurture || skipPool || sessionOnly) && entries.some((entry) => !findJobByEmail(entry.email));
    const localBatchColor = hasNewLocalEntry ? allocateLocalBatchColor() : null;
    const localBatchId = hasNewLocalEntry ? crypto.randomUUID() : null;
    const results = await Promise.all(entries.map((entry) => withEmailJobLock(entry.email, async () => {
      const existing = findJobByEmail(entry.email);
      checkMode(existing);
      if (existing) {
        if (nurture && nurtureTags.length) {
          existing.nurtureTags = normalizeNurtureTags([...(existing.nurtureTags || []), ...nurtureTags]);
          touch(existing);
          await saveJobMetadata(existing);
        }
        await updateJobCredentials(existing, entry, { proxyUrl, hasProxyUpdate: true });
        return { job: existing, updated: true };
      }
      return { job: await startJob(entry.email, entry, proxyUrl, { nurture, halfPriceMode, halfPriceCheckOnly, autoChangeEmail, autoChangeEmailTier, nurtureTags, clearOtherSessions, nurtureAuthorize, skipPool, sessionOnly, localBatchColor, localBatchId, ...poolOptions }), updated: false };
    })));
    sendJson(res, 201, {
      jobs: results.map((item) => publicJob(item.job)),
      created: results.filter((item) => !item.updated).length,
      updated: results.filter((item) => item.updated).length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/download-batch") {
    const body = await readJson(req);
    await downloadBatchResult(res, body.ids);
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/export-source") {
    const body = await readJson(req);
    await exportSourceAccounts(res, body.ids, body.format, { markExported: body.markExported !== false });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/delete-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const emails = [...new Set(selected.map((job) => job.email.toLowerCase()))];
    await Promise.all(emails.map((email) => withEmailJobLock(email, () => deleteJobsByEmail(email))));
    sendJson(res, 200, { deleted: emails.length });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/keepalive") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const results = await Promise.all(selected.map(async (job) => {
      if (!job.nurture) return { id: job.id, email: job.email, ok: false, error: "仅养号列表账号支持保活同步" };
      const outcome = await sessionKeepalive.trigger(job);
      return { id: job.id, email: job.email, ...outcome };
    }));
    const succeeded = results.filter((item) => item.ok).length;
    const relogins = results.filter((item) => item.reloginStarted).length;
    sendJson(res, 200, {
      jobs: selected.map(publicJob),
      results,
      succeeded,
      relogins,
      failed: results.filter((item) => !item.ok && !item.reloginStarted),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/nurture-authorize") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const results = [];
    for (const job of selected) {
      if (isActive(job.status)) {
        results.push({ id: job.id, email: job.email, ok: false, error: "当前任务正在执行或排队中" });
        continue;
      }
      await withEmailJobLock(job.email, async () => {
        await reloadMissingJobCredentials(job);
        stopMailPolling(job);
        releaseSmsNumber(job, "idle");
        job.queueRunId = null;
        job.runId = crypto.randomUUID();
        job.child?.kill("SIGTERM");
        job.child = null;
        job.lastError = null;
        job.mailApiError = null;
        job.smsError = null;
        job.phoneError = null;
        job.totpSetupError = null;
        job.passwordAddError = null;
        if (!job.emailChangeRemotePending && !job.pendingNewEmail) job.emailChangeError = null;
        job.proxyRegionOverride = null;
        job.parserTail = "";
        job.currentPhone = null;
        job.securityCheckRequired = false;
        job.restartRequired = false;
        job.autoRetryPaused = false;
        job.manualEmailWaiting = false;
        job.attempt += 1;
        job.proxyRiskRetryCount = 0;
        job.proxyConnectionFailureCount = 0;
        job.directTlsFallbackAttempted = false;
        job.proxyRiskRestarting = false;
        job.proxySessionAttemptIds.clear();
        job.proxyAttemptParserTail = "";
        job.mailCandidateCounts.clear();
        clearAutoRepairBlock(job);
        recordJobOperation(job, "reauthorize");
        appendJobLog(
          job,
          job.nurture
            ? `\n[nurture] 第 ${job.attempt} 次执行授权与自动绑手机号（完成后仍保留在原列表）。\n`
            : `\n[authorize] 第 ${job.attempt} 次执行授权与自动绑手机号。\n`,
        );
        enqueueJob(job, "full", "正在执行授权并自动绑定手机号");
      });
      results.push({ id: job.id, email: job.email, ok: true });
    }
    sendJson(res, 200, {
      jobs: selected.map(publicJob),
      results,
      started: results.filter((item) => item.ok).length,
      failed: results.filter((item) => !item.ok),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/nurture-subscription") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const results = [];
    const queue = [...selected];
    const worker = async () => {
      while (queue.length) {
        const job = queue.shift();
        if (!job) break;
        if (!job.sessionReady) {
          results.push({ id: job.id, email: job.email, ok: false, error: "账号尚未完成网页登录，无法刷新订阅" });
          continue;
        }
        const outcome = await sessionKeepalive.refreshSubscription(job);
        results.push({ id: job.id, email: job.email, ...outcome });
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, Math.max(1, selected.length)) }, () => worker()));
    const succeeded = results.filter((item) => item.ok).length;
    sendJson(res, 200, {
      jobs: selected.map(publicJob),
      results,
      succeeded,
      failed: results.filter((item) => !item.ok),
    });
    return;
  }

  const billingPortalMatch = requestUrl.pathname.match(/^\/api\/jobs\/([^/]+)\/billing-portal$/);
  if (req.method === "POST" && billingPortalMatch) {
    const job = jobs.get(billingPortalMatch[1]);
    if (!job || job.deleted) throw httpError(404, "未找到该任务");
    if (!job.sessionReady) throw httpError(409, "账号尚未完成网页登录，无法打开账单门户");
    const outcome = await sessionKeepalive.openBillingPortal(job);
    if (!outcome.ok) throw httpError(502, outcome.error || "获取账单门户链接失败");
    sendJson(res, 200, { url: outcome.url }, { "cache-control": "no-store" });
    return;
  }

  const quotaMatch = requestUrl.pathname.match(/^\/api\/jobs\/([^/]+)\/quota$/);
  if (req.method === "POST" && quotaMatch) {
    const job = jobs.get(quotaMatch[1]);
    if (!job || job.deleted) throw httpError(404, "未找到该任务");
    if (!job.sessionReady && !job.resultSaved) throw httpError(409, "账号尚未完成网页登录或 OAuth 授权，无法查询账号额度");
    const outcome = await sessionKeepalive.fetchQuota(job);
    if (!outcome.ok) throw httpError(502, outcome.error || "查询账号额度失败");
    sendJson(res, 200, { email: job.email, quota: outcome.quota }, { "cache-control": "no-store" });
    return;
  }

  const credentialsMatch = requestUrl.pathname.match(/^\/api\/jobs\/([^/]+)\/credentials$/);
  if (req.method === "POST" && credentialsMatch) {
    const job = jobs.get(credentialsMatch[1]);
    if (!job || job.deleted) throw httpError(404, "未找到该任务");
    let password = job.password || "";
    let totpSecret = job.totpSecret || "";
    let proxyUrl = job.proxyUrl || "";
    if ((!password && job.hasPasswordCredential) || (!totpSecret && job.hasTotpCredential) || (!proxyUrl && job.proxyProtected)) {
      const stored = await loadStoredLoginCredentials(job.email).catch(() => ({}));
      password ||= stored.password || "";
      totpSecret ||= stored.totpSecret || "";
      proxyUrl ||= stored.proxyUrl || "";
    }
    sendJson(res, 200, {
      email: job.email,
      emailRenamedFrom: job.emailRenamedFrom || null,
      password,
      totpSecret,
      mailApiUrl: job.mailApiUrl || "",
      mailRequestBody: job.mailRequestBody || "",
      proxyUrl,
      currentPhone: job.currentPhone || "",
    }, { "cache-control": "no-store" });
    return;
  }

  const updateAccountMatch = requestUrl.pathname.match(/^\/api\/jobs\/([^/]+)\/update-account$/);
  if (req.method === "POST" && updateAccountMatch) {
    const job = jobs.get(updateAccountMatch[1]);
    if (!job || job.deleted) throw httpError(404, "未找到该任务");
    const body = await readJson(req);
    const nextEmail = typeof body.email === "string" ? body.email.trim() : "";
    if (!isEmail(nextEmail)) throw httpError(400, "请输入有效的账号邮箱");
    const result = await withEmailPairLock(job.email, nextEmail, () => updateAccountDetails(job, { ...body, email: nextEmail }));
    sendJson(res, 200, result, { "cache-control": "no-store" });
    return;
  }

  const halfPriceUsedMatch = requestUrl.pathname.match(/^\/api\/jobs\/([^/]+)\/halfprice-used$/);
  if (req.method === "POST" && halfPriceUsedMatch) {
    const job = jobs.get(halfPriceUsedMatch[1]);
    if (!job || job.deleted) throw httpError(404, "未找到该任务");
    const body = await readJson(req);
    if (typeof body.used !== "boolean") throw httpError(400, "使用状态必须为布尔值");
    job.halfPriceUsed = body.used;
    job.halfPriceUsedAt = body.used ? new Date().toISOString() : null;
    if (body.used && job.nurture) {
      job.nurtureStatus = "stopped";
      job.nurtureNextKeepaliveAt = null;
      job.nurtureLastError = null;
    }
    job.updatedAt = new Date().toISOString();
    await saveJobMetadata(job);
    sendJson(res, 200, {
      ok: true,
      id: job.id,
      halfPriceUsed: job.halfPriceUsed,
      halfPriceUsedAt: job.halfPriceUsedAt,
      nurtureStatus: job.nurtureStatus || null,
    }, { "cache-control": "no-store" });
    return;
  }

  const shareMatch = requestUrl.pathname.match(/^\/api\/jobs\/([^/]+)\/share$/);
  if (req.method === "POST" && shareMatch) {
    const job = jobs.get(shareMatch[1]);
    if (!job || job.deleted) throw httpError(404, "未找到该任务");
    const body = await readJson(req).catch(() => ({}));
    const currentRegion = resolveJobProxyCountry(job);
    if (!job.shareToken || body?.regenerate === true) {
      job.shareToken = crypto.randomBytes(32).toString("base64url");
      job.shareCreatedAt = new Date().toISOString();
      job.shareProxyCountry = currentRegion;
      job.updatedAt = job.shareCreatedAt;
      await saveJobMetadata(job);
    } else if (!job.shareProxyCountry && currentRegion) {
      job.shareProxyCountry = currentRegion;
      await saveJobMetadata(job);
    }
    sendJson(res, 200, {
      ok: true,
      id: job.id,
      token: job.shareToken,
      path: `/gift/${job.shareToken}`,
      proxyCountry: normalizeProxyCountry(job.shareProxyCountry) || currentRegion || null,
      createdAt: job.shareCreatedAt,
    }, { "cache-control": "no-store" });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/enable-pool") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const poolOptions = await readPoolOptions({
      poolGroupIds: body.poolGroupIds,
      forcePriority: body.forcePriority,
    });
    const validate = (job) => {
      if (job.deleted || jobs.get(job.id) !== job) throw httpError(409, `${job.email} 任务状态已变化，请刷新后重试`);
      if (job.sessionOnly && !job.nurture) throw httpError(409, `${job.email} 为仅获取 Session 模式，没有 Codex 授权文件，无法直接转入号池`);
      if (job.nurture && isActive(job.status)) throw httpError(409, `${job.email} 当前正在执行登录任务，请等待完成后再转入号池`);
      if (!job.skipPool && !job.nurture) throw httpError(409, `${job.email} 已是号池账号，无需重复转入`);
      assertPoolEnableAllowed(job);
    };
    selected.forEach(validate);
    const settled = await Promise.allSettled(selected.map((job) => withEmailJobLock(job.email, async () => {
      validate(job);
      const fromNurture = Boolean(job.nurture);
      if (fromNurture) {
        await reloadMissingJobCredentials(job);
        if (!job.password && !job.hasPasswordCredential && !job.mailApiUrl) {
          throw httpError(409, `${job.email} 缺少登录密码或收码配置，无法自动执行 Codex OAuth 入池`);
        }
      }
      const previous = {
        nurture: job.nurture,
        nurtureStatus: job.nurtureStatus,
        nurtureNextKeepaliveAt: job.nurtureNextKeepaliveAt,
        nurtureLastError: job.nurtureLastError,
        sessionOnly: job.sessionOnly,
        skipPool: job.skipPool,
        localBatchColor: job.localBatchColor,
        localBatchId: job.localBatchId,
        poolGroupIds: job.poolGroupIds,
        forcePriority: job.forcePriority,
        lastOperationType: job.lastOperationType,
        lastOperationAt: job.lastOperationAt,
        updatedAt: job.updatedAt,
      };
      job.nurture = false;
      job.nurtureStatus = null;
      job.nurtureNextKeepaliveAt = null;
      job.nurtureLastError = null;
      if (fromNurture) job.sessionOnly = false;
      job.skipPool = false;
      job.localBatchColor = null;
      job.localBatchId = null;
      job.poolGroupIds = poolOptions.poolGroupIds;
      job.forcePriority = poolOptions.forcePriority === true;
      recordJobOperation(job, "enable_pool");
      touch(job);
      try {
        await saveJobMetadata(job);
      } catch (error) {
        Object.assign(job, previous);
        throw error;
      }
      if (fromNurture) {
        appendJobLog(job, "[nurture] 已从养号列表转入号池，立即自动排队执行 Codex OAuth 授权并入池。\n");
        await forceReloginJob(job, {});
      }
      return { job, fromNurture };
    })));
    const updated = [];
    const failed = [];
    settled.forEach((outcome, index) => {
      if (outcome.status === "fulfilled") updated.push(outcome.value);
      else failed.push({ id: selected[index].id, email: selected[index].email, error: outcome.reason?.message || "转入号池失败" });
    });
    if (!updated.length) {
      const firstError = settled.find((item) => item.status === "rejected")?.reason;
      throw firstError || httpError(409, "选中的账号均无法转入号池");
    }
    updated.forEach(({ job, fromNurture }) => { if (!fromNurture) syncEnabledPoolJob(job); });
    scheduleQueuedJobs();
    sendJson(res, 200, { jobs: updated.map(({ job }) => publicJob(job)), updated: updated.length, failed });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/move-to-nurture") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const validate = (job) => {
      if (job.deleted || jobs.get(job.id) !== job) throw httpError(409, `${job.email} 任务状态已变化，请刷新后重试`);
      if (isActive(job.status)) throw httpError(409, `${job.email} 当前正在执行任务，请等待完成后再转入养号列表`);
      if (job.nurture && !job.halfPriceMode) throw httpError(409, `${job.email} 已在养号列表中`);
      assertPoolEnableAllowed(job);
    };
    selected.forEach(validate);
    const settled = await Promise.allSettled(selected.map((job) => withEmailJobLock(job.email, async () => {
      validate(job);
      const previous = {
        nurture: job.nurture,
        halfPriceMode: job.halfPriceMode,
        skipPool: job.skipPool,
        nurtureStatus: job.nurtureStatus,
        nurtureNextKeepaliveAt: job.nurtureNextKeepaliveAt,
        nurtureLastError: job.nurtureLastError,
        updatedAt: job.updatedAt,
      };
      const keepaliveStopped = !job.sessionReady || isJobExported(job) || Boolean(job.autoRepairBlocked);
      job.nurture = true;
      job.halfPriceMode = false;
      job.skipPool = true;
      job.nurtureStatus = keepaliveStopped ? "stopped" : "alive";
      job.nurtureNextKeepaliveAt = keepaliveStopped ? null : sessionKeepalive.nextKeepaliveAt();
      job.nurtureLastError = null;
      touch(job);
      try {
        await saveJobMetadata(job);
      } catch (error) {
        Object.assign(job, previous);
        throw error;
      }
      appendJobLog(job, "[nurture] 已从授权任务列表转入养号列表（保留原登录状态与资料，不修改 Sub2API）。\n");
      return job;
    })));
    const updated = [];
    const failed = [];
    settled.forEach((outcome, index) => {
      if (outcome.status === "fulfilled") updated.push(outcome.value);
      else failed.push({ id: selected[index].id, email: selected[index].email, error: outcome.reason?.message || "转入养号列表失败" });
    });
    if (!updated.length) {
      const firstError = settled.find((item) => item.status === "rejected")?.reason;
      throw firstError || httpError(409, "选中的账号均无法转入养号列表");
    }
    sendJson(res, 200, { jobs: updated.map(publicJob), updated: updated.length, failed });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/reauthorize-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const unsupported = selected.find(
      (job) => !["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status),
    );
    if (unsupported) throw httpError(409, `${unsupported.email} 当前仍在进行中，不能重新授权`);
    await Promise.all(selected.map((job) => withEmailJobLock(job.email, async () => {
      if (job.status === "completed") await regenerateJob(job, body);
      else await retryJob(job, body);
    })));
    sendJson(res, 200, { jobs: selected.map(publicJob), started: selected.length });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/relogin-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const started = await Promise.all(selected.map((job) => withEmailJobLock(job.email, async () => {
      if (!canForceRelogin(job)) return null;
      await forceReloginJob(job, body);
      return job;
    })));
    const eligible = started.filter(Boolean);
    if (!eligible.length) throw httpError(409, "选中的账号当前都不能重新登录");
    sendJson(res, 200, {
      jobs: eligible.map(publicJob),
      started: eligible.length,
      skipped: selected.length - eligible.length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/setup-2fa-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const started = await Promise.all(selected.map((job) => withEmailJobLock(job.email, async () => {
      if (!canSetupTotp(job)) return null;
      await startTotpSetup(job, body);
      return job;
    })));
    const eligible = started.filter(Boolean);
    if (!eligible.length) throw httpError(409, "选中的账号都不能设置 2FA");
    sendJson(res, 200, {
      jobs: eligible.map(publicJob),
      started: eligible.length,
      skipped: selected.length - eligible.length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/add-password-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const started = await Promise.all(selected.map((job) => withEmailJobLock(job.email, async () => {
      if (!canAddPassword(job)) return null;
      await startPasswordAdd(job, body);
      return job;
    })));
    const eligible = started.filter(Boolean);
    if (!eligible.length) throw httpError(409, "选中的账号当前都不能添加密码");
    sendJson(res, 200, {
      jobs: eligible.map(publicJob),
      started: eligible.length,
      skipped: selected.length - eligible.length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/change-email-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const poolTier = body.poolTier === "long" || body.poolTier === "temp" ? body.poolTier : "temp";
    const skipRenamed = body.skipRenamed !== false;
    const results = [];
    for (const job of selected) {
      if (!canChangeEmail(job)) {
        results.push({ id: job.id, email: job.email, ok: false, skipped: true, error: "当前任务正在执行或排队中" });
        continue;
      }
      if (skipRenamed && job.emailRenamedFrom) {
        results.push({ id: job.id, email: job.email, ok: false, skipped: true, error: "已换绑邮箱" });
        continue;
      }
      try {
        await withEmailJobLock(job.email, () => startEmailChange(job, { usePool: true, poolTier }));
        results.push({ id: job.id, email: job.email, ok: true });
      } catch (error) {
        results.push({ id: job.id, email: job.email, ok: false, error: error?.message || "发起换绑失败" });
      }
    }
    const started = results.filter((item) => item.ok).length;
    const skipped = results.filter((item) => item.skipped).length;
    const failed = results.filter((item) => !item.ok && !item.skipped);
    if (!started) {
      const firstReason = failed[0]?.error || results[0]?.error || "选中的账号当前都不能换绑邮箱";
      throw httpError(409, firstReason);
    }
    sendJson(res, 200, {
      jobs: selected.map(publicJob),
      results,
      started,
      skipped,
      failed,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/cancel-all") {
    const canceled = await cancelAllJobs();
    sendJson(res, 200, { canceled });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/groups") {
    const body = await readJson(req);
    const config = normalizeSub2ApiConfig(body.config);
    const payload = await requestSub2Api(config, "/api/v1/admin/groups/all?platform=openai");
    const groups = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
    sendJson(res, 200, {
      groups: groups
        .filter((group) => group && Number.isInteger(Number(group.id)))
        .map((group) => ({
          id: Number(group.id),
          name: String(group.name || `号池 ${group.id}`),
          status: String(group.status || "active"),
        })),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/options") {
    const body = await readJson(req);
    const config = normalizeSub2ApiConfig(body.config);
    const [groupPayload, proxyPayload] = await Promise.all([
      requestSub2Api(config, "/api/v1/admin/groups/all?platform=openai"),
      requestSub2Api(config, "/api/v1/admin/proxies/all"),
    ]);
    const groups = Array.isArray(groupPayload) ? groupPayload : Array.isArray(groupPayload?.data) ? groupPayload.data : [];
    const proxies = Array.isArray(proxyPayload) ? proxyPayload : Array.isArray(proxyPayload?.data) ? proxyPayload.data : [];
    sendJson(res, 200, {
      groups: groups
        .filter((group) => group && Number.isInteger(Number(group.id)))
        .map((group) => ({ id: Number(group.id), name: String(group.name || `号池 ${group.id}`), status: String(group.status || "active") })),
      proxies: proxies
        .filter((proxy) => proxy && Number.isInteger(Number(proxy.id)))
        .map((proxy) => ({
          id: Number(proxy.id),
          name: String(proxy.name || `代理 ${proxy.id}`),
          protocol: String(proxy.protocol || ""),
          host: String(proxy.host || ""),
          port: Number(proxy.port || 0),
          ipAddress: String(proxy.ip_address || ""),
          status: String(proxy.status || "active"),
        })),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/upload") {
    const body = await readJson(req);
    const config = normalizeSub2ApiConfig(body.config);
    const selected = resolveSelectedJobs(body.ids);
    const downloadable = selected.filter((job) => job.resultSaved);
    if (downloadable.length === 0) throw httpError(409, "选中的任务里没有已完成的导入文件");
    const payload = await buildSub2ApiUploadPayload(downloadable);
    const idempotencyKey = `tosub2-upload-${crypto.randomUUID()}`;

    const accounts = payload.accounts.map((account) => {
      const { proxy_key: _proxyKey, ...accountData } = account;
      const credentials = { ...(account.credentials || {}) };
      const extra = {
        ...(account.extra && typeof account.extra === "object" ? account.extra : {}),
        codex_fingerprint_mode: config.codexFingerprintMode,
      };
      if (config.modelWhitelist.length) {
        credentials.model_mapping = Object.fromEntries(config.modelWhitelist.map((model) => [model, model]));
      }
      return {
        ...accountData,
        credentials,
        extra,
        status: "active",
        schedulable: true,
        group_ids: config.groupIds.length ? config.groupIds : (account.group_ids || []),
        ...(config.proxyId ? { proxy_id: config.proxyId } : {}),
        ...(config.concurrency !== null ? { concurrency: config.concurrency } : {}),
        ...(config.loadFactor !== null ? { load_factor: config.loadFactor } : {}),
        ...(config.priority !== null ? { priority: config.priority } : {}),
      };
    });
    const result = await requestSub2Api(config, "/api/v1/admin/accounts/batch", {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ accounts }),
    });

    sendJson(res, 200, {
      selected: selected.length,
      uploaded: downloadable.length,
      skipped: selected.length - downloadable.length,
      groupIds: config.groupIds,
      result,
    });
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/api/sub2api/monitor") {
    sendJson(res, 200, publicSub2ApiMonitorState());
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/monitor") {
    const body = await readJson(req);
    if (body.enabled) {
      const config = normalizeSub2ApiConfig(body.config);
      sub2ApiMonitorConfig = { ...config, enabled: true };
    } else {
      sub2ApiMonitorConfig = null;
    }
    sub2ApiMonitorState.lastError = null;
    await persistSub2ApiMonitorConfiguration();
    scheduleSub2ApiMonitor();
    sendJson(res, 200, publicSub2ApiMonitorState());
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/monitor/check") {
    if (!sub2ApiMonitorConfig?.enabled) throw httpError(409, "请先启用 Sub2API 号池监控");
    const result = await runSub2ApiMonitor("manual");
    sendJson(res, 200, { ...publicSub2ApiMonitorState(), result });
    return;
  }

  const providerOptionsMatch = /^\/api\/sms-providers\/([a-z0-9_-]+)\/options$/.exec(requestUrl.pathname);
  if (req.method === "POST" && providerOptionsMatch) {
    const body = await readJson(req);
    let smsClient;
    try {
      smsClient = createSmsProvider(providerOptionsMatch[1], body.config, {
        lubanApiBase: process.env.LUBAN_SMS_API_BASE,
        smsBowerApiBase: process.env.SMSBOWER_API_BASE,
      });
      if (!smsClient.listNumberOptions) throw httpError(400, "该接码平台不支持价格查询");
      const options = await smsClient.listNumberOptions();
      sendJson(res, 200, { providerId: smsClient.id, options });
    } catch (error) {
      if (error?.status) throw error;
      throw httpError(502, safeSmsProviderError(error, body.config?.apiKey));
    }
    return;
  }

  const match = /^\/api\/jobs\/([a-f0-9-]+)(?:\/(input|cancel|retry|regenerate|relogin|setup-2fa|rotate-2fa|clear-sessions|add-password|change-email|logs|download|sms-number|sms-switch|luban-number))?$/.exec(requestUrl.pathname);
  if (!match) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }

  const job = jobs.get(match[1]);
  if (!job) {
    sendJson(res, 404, { error: "Login flow not found" });
    return;
  }

  const action = match[2];
  if (req.method === "GET" && action === "logs") {
    sendJson(res, 200, { id: job.id, logs: job.logs });
    return;
  }
  if (req.method === "GET" && action === "download") {
    await downloadResult(res, job);
    return;
  }
  if (req.method === "POST" && action === "sms-switch") {
    if (!GPTPLUSCH_SMS_AUTO || job.status !== "phone_otp" || job.smsStatus !== "error"
      || !job.smsClient || (!job.smsCanSwitch && !job.smsRecoverSwitch)) throw httpError(409, "当前未等待换号，请刷新该账号状态");
    void switchSmsNumber(job);
    sendJson(res, 202, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && ["sms-number", "luban-number"].includes(action)) {
    if (GPTPLUSCH_SMS_AUTO) {
      const body = await readJson(req);
      if (body.replace === true) {
        if (!["phone", "phone_otp"].includes(job.status) || !job.child) throw httpError(409, "当前任务不在手机号验证步骤，无法更换 CDK");
        if (job.smsReplacing) throw httpError(409, "正在更换 CDK，请稍候");
        let cdk;
        try { cdk = body.pool === true ? null : normalizeGptpluschCdk(body.cdk); }
        catch (error) { throw httpError(400, error.message); }
        void replaceSmsCdk(job, cdk);
        sendJson(res, 202, { job: publicJob(job) });
        return;
      }
      requireStage(job, "phone");
      if (job.smsClient || ["requesting", "waiting_stock", "retrying", "pool_checking", "switching"].includes(job.smsStatus)) throw httpError(409, "原 CDK 会话仍在处理中，请勿重复取卡或提交");
      let cdk;
      try { cdk = body.pool === true ? null : normalizeGptpluschCdk(body.cdk); }
      catch (error) { throw httpError(400, error.message); }
      void acquirePoolNumber(job, cdk);
      sendJson(res, 202, { job: publicJob(job) });
      return;
    }
    if (SMS688_AUTO) {
      requireStage(job, "phone");
      if (job.smsStatus === "requesting") throw httpError(409, "SMS688 正在取号，请等待当前请求完成");
      void acquireSmsNumber(job, "sms688", { apiKey: SMS688_API_KEY }).catch(() => {});
      sendJson(res, 202, { job: publicJob(job) });
      return;
    }
    const body = await readJson(req);
    const providerId = action === "luban-number" ? "luban" : body.providerId;
    const config = action === "luban-number"
      ? { apiKey: body.apiKey, serviceId: body.serviceId }
      : body.config;
    await withEmailJobLock(job.email, () => acquireSmsNumber(job, providerId, config));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "cancel") {
    await withEmailJobLock(job.email, () => cancelJob(job));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "retry") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => retryJob(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "regenerate") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => regenerateJob(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "relogin") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => forceReloginJob(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "setup-2fa") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => startTotpSetup(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "rotate-2fa") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => startTotpRotate(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "clear-sessions") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => startClearOtherSessions(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "add-password") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => startPasswordAdd(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "change-email") {
    const body = await readJson(req);
    const nextEmail = String(body.retryApply || body.retryRemote ? job.pendingNewEmail || job.email : body.newEmail || "").trim();
    await withEmailPairLock(job.email, nextEmail, () => startEmailChange(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "input") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => submitJobInput(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }

  sendJson(res, 405, { error: "Method not allowed" });
}

function halfPricePromoBucket(job) {
  const sub = job?.nurtureSubscription || null;
  if (!sub || !sub.checkedAt) return "unknown";
  if (!sub.isHalfPrice) return "none";
  const promo = sub.eligiblePromo || null;
  let months = null;
  if (promo?.durationPeriods && (!promo.durationPeriod || promo.durationPeriod === "month")) {
    months = Number(promo.durationPeriods);
  } else if (promo?.id) {
    const m = String(promo.id).match(/(\d+)[-_]?month/i);
    if (m) months = Number(m[1]);
  }
  if (months === 1) return "1m";
  if (months === 2) return "2m";
  if (months === 3) return "3m";
  return "other";
}

async function sendJobsPage(res, requestedPage, options = {}) {
  await syncCompletedOutputs();
  const normalizedOptions = Array.isArray(options) ? { emailFilter: options } : (options || {});
  const emailFilter = normalizedOptions.emailFilter || null;
  const search = String(normalizedOptions.query || "").trim().toLowerCase();
  const range = String(normalizedOptions.range || "all");
  const status = String(normalizedOptions.status || "");
  const nurtureStatus = String(normalizedOptions.nurtureStatus || "");
  const tagFilter = String(normalizedOptions.tag || "").trim().toLowerCase();
  const exportState = String(normalizedOptions.exportState || "");
  const healthFilter = String(normalizedOptions.health || "");
  const promoFilter = String(normalizedOptions.promoFilter || "");
  const usedFilter = String(normalizedOptions.usedFilter || "");
  const renamedFilter = String(normalizedOptions.renamedFilter || "");
  const category = String(normalizedOptions.category || "all");
  const batchKey = String(normalizedOptions.batchKey || "");
  const sortMode = String(normalizedOptions.sort || "operation_desc");
  const idSet = normalizedOptions.ids?.length ? new Set(normalizedOptions.ids) : null;

  const createdTimestamp = (job) => Date.parse(job.createdAt) || 0;
  const allJobs = listUniqueJobs().sort((a, b) => {
    if (sortMode === "created_desc") return createdTimestamp(b) - createdTimestamp(a) || jobSortTimestamp(b) - jobSortTimestamp(a);
    if (sortMode === "created_asc") return createdTimestamp(a) - createdTimestamp(b) || jobSortTimestamp(a) - jobSortTimestamp(b);
    return jobSortTimestamp(b) - jobSortTimestamp(a);
  });
  const halfPriceJobs = allJobs.filter((job) => job.halfPriceMode === true);
  const nurtureJobs = allJobs.filter((job) => job.nurture === true && !job.halfPriceMode);
  const taskJobs = allJobs.filter((job) => !job.nurture);
  const blockedSet = getExternalBlockedJobIds();
  if (normalizedOptions.blockedIds?.length) {
    for (const id of normalizedOptions.blockedIds) blockedSet.add(id);
  }
  for (const job of taskJobs) {
    if (job.autoRepairBlocked) blockedSet.add(job.id);
  }

  const emailSet = emailFilter?.length ? new Set(emailFilter) : null;
  const day = 86_400_000;
  const offset = 8 * 3_600_000;
  const today = Math.floor((Date.now() + offset) / day) * day - offset;
  const since = range === "today" ? today : range === "week" ? today - 6 * day : 0;

  const scopeJobs = idSet ? allJobs : (category === "halfprice" ? halfPriceJobs : category === "nurture" ? nurtureJobs : taskJobs);
  const visibleJobs = scopeJobs.filter((job) => {
    if (idSet && !idSet.has(job.id)) return false;
    if (emailSet && !emailSet.has(job.email.toLowerCase())) return false;
    const isLocal = Boolean(job.skipPool || job.sessionOnly);
    if (category === "pool" && isLocal) return false;
    if (category === "local" && !isLocal) return false;
    if (batchKey && jobBatchKeyOf(job) !== batchKey) return false;
    if (search && ![job.email, job.emailRenamedFrom, job.id, ...(Array.isArray(job.nurtureTags) ? job.nurtureTags : [])].some((value) => String(value || "").toLowerCase().includes(search))) return false;
    if (tagFilter && !(Array.isArray(job.nurtureTags) && job.nurtureTags.some((t) => String(t).toLowerCase() === tagFilter))) return false;
    if (exportState === "unexported" && isJobExported(job)) return false;
    if (exportState === "exported" && !isJobExported(job)) return false;
    if (healthFilter === "alive" && !isJobAlive(job, blockedSet)) return false;
    if (healthFilter === "dead" && !isJobDead(job, blockedSet)) return false;
    if (usedFilter === "used" && !job.halfPriceUsed) return false;
    if (usedFilter === "unused" && job.halfPriceUsed) return false;
    if (renamedFilter === "renamed" && !job.emailRenamedFrom) return false;
    if (renamedFilter === "unrenamed" && job.emailRenamedFrom) return false;
    if (promoFilter) {
      const bucket = halfPricePromoBucket(job);
      if (promoFilter === "any") {
        if (!job.nurtureSubscription?.isHalfPrice) return false;
      } else if (bucket !== promoFilter) {
        return false;
      }
    }
    if (nurtureStatus) {
      const effectiveNurtureStatus = job.nurtureStatus || (job.sessionReady ? "alive" : "pending");
      if (effectiveNurtureStatus !== nurtureStatus) return false;
    }
    if (status === "blocked") {
      if (!blockedSet.has(job.id)) return false;
    } else if (status === "active") {
      if (INACTIVE_JOB_STATUSES.has(job.status) || isWaitingForManualEmail(job)) return false;
    } else if (status && job.status !== status) {
      return false;
    }
    if (since > 0 && jobSortTimestamp(job) < since) return false;
    return true;
  });

  const poolCount = taskJobs.filter((job) => !(job.skipPool || job.sessionOnly)).length;
  const blockedJobIds = taskJobs.filter((job) => blockedSet.has(job.id)).map((job) => job.id);
  const total = visibleJobs.length;
  const totalPages = idSet ? 1 : Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = idSet ? 1 : Math.min(requestedPage, totalPages);
  const start = (page - 1) * PAGE_SIZE;
  const pageJobs = idSet ? visibleJobs : visibleJobs.slice(start, start + PAGE_SIZE);
  const hasFilter = Boolean(emailSet || idSet || search || status || nurtureStatus || promoFilter || usedFilter || renamedFilter || batchKey || range !== "all" || (category !== "all" && category !== "nurture" && category !== "halfprice"));
  const activeNurtureScope = category === "halfprice" ? halfPriceJobs : nurtureJobs;
  const selectionSource = emailSet ? visibleJobs : (category === "halfprice" ? halfPriceJobs : category === "nurture" ? nurtureJobs : taskJobs);
  const promoCounts = { any: 0, m1: 0, m2: 0, m3: 0, other: 0, none: 0, unknown: 0 };
  for (const job of activeNurtureScope) {
    const bucket = halfPricePromoBucket(job);
    if (job.nurtureSubscription?.isHalfPrice) promoCounts.any += 1;
    if (bucket === "1m") promoCounts.m1 += 1;
    else if (bucket === "2m") promoCounts.m2 += 1;
    else if (bucket === "3m") promoCounts.m3 += 1;
    else if (bucket === "other") promoCounts.other += 1;
    else if (bucket === "none") promoCounts.none += 1;
    else promoCounts.unknown += 1;
  }

  sendJson(res, 200, {
    serverFiltered: true,
    jobs: pageJobs.map(publicJob),
    selection: selectionSource.map(publicSelectionJob),
    pagination: { page, pageSize: PAGE_SIZE, total, totalPages, totalAll: scopeJobs.length },
    filter: { active: hasFilter, requested: emailFilter?.length || 0, matched: total },
    stats: {
      active: allJobs.filter(occupiesActiveSlot).length,
      waiting: allJobs.filter(isWaitingForManualEmail).length,
      queued: allJobs.filter((job) => job.status === "queued").length,
      completed: taskJobs.filter((job) => job.status === "completed").length,
      failed: taskJobs.filter((job) => job.status === "failed").length,
    },
    nurtureStats: {
      total: activeNurtureScope.length,
      alive: activeNurtureScope.filter((job) => (job.nurtureStatus || (job.sessionReady ? "alive" : "pending")) === "alive").length,
      expired: activeNurtureScope.filter((job) => job.nurtureStatus === "expired").length,
      relogin: activeNurtureScope.filter((job) => job.nurtureStatus === "relogin").length,
      stopped: activeNurtureScope.filter((job) => job.nurtureStatus === "stopped").length,
      pending: activeNurtureScope.filter((job) => !job.sessionReady && job.nurtureStatus !== "expired" && job.nurtureStatus !== "relogin" && job.nurtureStatus !== "stopped").length,
      error: activeNurtureScope.filter((job) => job.nurtureStatus === "error").length,
      halfPriceEligible: promoCounts.any,
      used: activeNurtureScope.filter((job) => job.halfPriceUsed === true).length,
      unused: activeNurtureScope.filter((job) => !job.halfPriceUsed).length,
      renamed: activeNurtureScope.filter((job) => Boolean(job.emailRenamedFrom)).length,
      unrenamed: activeNurtureScope.filter((job) => !job.emailRenamedFrom).length,
      promoCounts,
    },
    categories: { all: taskJobs.length, pool: poolCount, local: taskJobs.length - poolCount, nurture: nurtureJobs.length, halfPrice: halfPriceJobs.length },
    quickCounts: {
      all: scopeJobs.length,
      unexported: scopeJobs.filter((job) => !isJobExported(job)).length,
      alive: scopeJobs.filter((job) => isJobAlive(job, blockedSet)).length,
      dead: scopeJobs.filter((job) => isJobDead(job, blockedSet)).length,
      renamed: scopeJobs.filter((job) => Boolean(job.emailRenamedFrom)).length,
      unrenamed: scopeJobs.filter((job) => !job.emailRenamedFrom).length,
    },
    nurtureTags: computeNurtureTagSummary(activeNurtureScope),
    batchGroups: computeRecentBatchGroups(category === "halfprice" ? halfPriceJobs : category === "nurture" ? nurtureJobs : taskJobs),
    blocked: { count: blockedJobIds.length, jobIds: blockedJobIds },
  });
}

function normalizeEmailFilter(value) {
  if (!Array.isArray(value) || value.length === 0) throw httpError(400, "请至少输入一个筛选邮箱");
  if (value.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多筛选 ${MAX_BATCH_JOBS} 个邮箱`);
  const unique = new Set();
  value.forEach((item, index) => {
    const email = String(item || "").trim().toLowerCase();
    if (!isEmail(email)) throw httpError(400, `第 ${index + 1} 个筛选邮箱格式错误`);
    unique.add(email);
  });
  return [...unique];
}

function normalizeLocalBatchColor(value) {
  return Number.isInteger(value) && value >= 0 && value < LOCAL_BATCH_COLOR_COUNT ? value : null;
}

function normalizeLocalBatchId(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function allocateLocalBatchColor() {
  localBatchColorInitialized = true;
  const color = nextLocalBatchColor;
  nextLocalBatchColor = (nextLocalBatchColor + 1) % LOCAL_BATCH_COLOR_COUNT;
  return color;
}

function syncNextLocalBatchColorFromJobs() {
  if (localBatchColorInitialized) return;
  let latestTime = -1;
  let latestColor = null;
  for (const job of jobs.values()) {
    const color = normalizeLocalBatchColor(job.localBatchColor);
    if (color === null || (!job.skipPool && !job.sessionOnly)) continue;
    const time = Date.parse(job.createdAt) || 0;
    if (time >= latestTime) {
      latestTime = time;
      latestColor = color;
    }
  }
  if (latestColor !== null) nextLocalBatchColor = (latestColor + 1) % LOCAL_BATCH_COLOR_COUNT;
  localBatchColorInitialized = true;
}

function assertAccountUpdateAllowed(job) {
  return job;
}

async function updateAccountDetails(job, body = {}) {
  if (!job || job.deleted || jobs.get(job.id) !== job) throw httpError(404, "未找到该任务");
  assertAccountUpdateAllowed(job);
  if (isActive(job.status)) throw httpError(409, "任务正在进行中，请等待当前流程结束或取消后再更新账号资料");

  const nextEmail = typeof body.email === "string" ? body.email.trim() : "";
  if (!isEmail(nextEmail)) throw httpError(400, "请输入有效的账号邮箱");
  if (body.password !== undefined && typeof body.password !== "string") throw httpError(400, "密码格式错误");
  if (body.totpSecret !== undefined && typeof body.totpSecret !== "string") throw httpError(400, "2FA 密钥格式错误");
  if (body.mailApiUrl !== undefined && typeof body.mailApiUrl !== "string") throw httpError(400, "接码地址格式错误");
  if (body.mailRequestBody !== undefined && typeof body.mailRequestBody !== "string") throw httpError(400, "取码请求内容格式错误");

  const rawPassword = typeof body.password === "string" ? body.password : "";
  const rawTotp = typeof body.totpSecret === "string" ? body.totpSecret.trim() : "";
  const rawMailApiUrl = typeof body.mailApiUrl === "string" ? body.mailApiUrl.trim() : "";
  if (rawMailApiUrl && !validateMailApiUrl(rawMailApiUrl)) {
    throw httpError(400, "接码地址必须是有效的 http:// 或 https:// 地址");
  }
  const rawMailRequestBody = body.mailRequestBody !== undefined
    ? body.mailRequestBody
    : (rawMailApiUrl === (job.mailApiUrl || "") ? (job.mailRequestBody || "") : "");

  const oldEmail = job.email;
  const emailChanged = oldEmail.toLowerCase() !== nextEmail.toLowerCase();
  if (emailChanged) {
    const duplicate = findJobByEmail(nextEmail);
    if (duplicate && duplicate.id !== job.id) {
      throw httpError(409, `本地已存在邮箱为 ${nextEmail} 的账号，请先处理重复账号`);
    }
  }

  const normalized = normalizeLoginCredentials({
    password: rawPassword,
    totpSecret: rawTotp,
    mailApiUrl: rawMailApiUrl,
    mailRequestBody: rawMailRequestBody,
  });
  const stored = await loadStoredLoginCredentials(oldEmail).catch(() => ({}));
  const nextProxyUrl = job.proxyUrl || stored.proxyUrl || "";
  const persisted = await saveStoredLoginCredentials(nextEmail, {
    password: normalized.password,
    totpSecret: normalized.totpSecret,
    proxyUrl: nextProxyUrl,
  });
  if (emailChanged && persisted) {
    await deleteStoredLoginCredentials(oldEmail);
  }

  stopMailPolling(job);
  if (emailChanged) {
    job.email = nextEmail;
    job.emailRenamedFrom = oldEmail;
    job.pendingNewEmail = null;
    job.pendingNewMailApiUrl = null;
    job.pendingNewMailRequestBody = "";
    job.loginCheckpointAvailable = false;
    await removePrivateFile(job.checkpointPath);
  }
  job.loginMode = normalized.loginMode;
  job.password = normalized.password;
  job.totpSecret = normalized.totpSecret;
  job.hasPasswordCredential = Boolean(normalized.password);
  job.hasTotpCredential = Boolean(normalized.totpSecret);
  job.totpKnownEnabled = Boolean(normalized.totpSecret);
  job.mailApiUrl = normalized.mailApiUrl;
  job.mailRequestBody = normalized.mailRequestBody;
  job.mailSeenCandidateKeys.clear();
  job.mailCandidateCounts.clear();
  job.mailStatus = job.mailApiUrl ? "baseline" : "manual";
  job.mailApiError = null;
  job.passwordAddError = null;
  job.totpSetupError = null;
  if (!job.emailChangeRemotePending) job.emailChangeError = null;
  recordJobOperation(job, "account_update");
  appendJobLog(
    job,
    emailChanged
      ? "[account] 已手动更新账号邮箱及登录资料，敏感字段未写入日志。\n"
      : "[account] 已手动更新账号登录资料，敏感字段未写入日志。\n",
  );

  let published = null;
  if (emailChanged) {
    published = await publishRenamedEmail(job, oldEmail);
    if (!persisted && (normalized.password || normalized.totpSecret || nextProxyUrl) && !job.emailChangeError) {
      job.emailChangeError = "本地邮箱已更新，但新邮箱的登录凭据未能写入系统凭据存储，请在重启前导出账号原始信息。";
    }
  }

  touch(job);
  await saveJobMetadata(job);
  return {
    job: publicJob(job),
    emailChanged,
    remoteUpdated: Boolean(published?.updated),
    remotePending: Boolean(job.emailChangeRemotePending),
  };
}

function assertPoolEnableAllowed(job) {
  return job;
}

function syncEnabledPoolJob(job) {
  return { synced: false };
}

async function readPoolOptions(body) {
  const { poolGroupIds, forcePriority = false } = body;
  if (typeof forcePriority !== "boolean") throw httpError(400, "强制优先选项必须为布尔值");
  if ((body.skipPool || body.sessionOnly) && (poolGroupIds !== undefined || forcePriority)) {
    throw httpError(400, "当前模式不导入号池，请取消分组和强制优先设置");
  }
  if (poolGroupIds === undefined) return { forcePriority };
  if (!Array.isArray(poolGroupIds) || !poolGroupIds.length || poolGroupIds.some(id => !Number.isSafeInteger(id) || id <= 0)) {
    throw httpError(400, "请至少选择一个有效的号池分组");
  }
  return { poolGroupIds: [...new Set(poolGroupIds)], forcePriority };
}

async function startJob(email, credentials = {}, proxyUrl = null, options = {}) {
  const { loginMode, mailApiUrl, mailRequestBody, password, totpSecret } = normalizeLoginCredentials(credentials);
  await saveStoredLoginCredentials(email, { password, totpSecret, proxyUrl });
  const id = crypto.randomUUID();
  const outputDir = path.join(OUTPUT_ROOT, id);
  const outputPath = path.join(outputDir, "sub2api-import-oauth.json");
  const sessionPath = path.join(outputDir, "chatgpt-session.json");
  const checkpointPath = path.join(outputDir, LOGIN_CHECKPOINT_FILENAME);
  const totpResultPath = path.join(outputDir, TOTP_SETUP_RESULT_FILENAME);
  const passwordAddResultPath = path.join(outputDir, PASSWORD_ADD_RESULT_FILENAME);
  const emailChangeResultPath = path.join(outputDir, EMAIL_CHANGE_RESULT_FILENAME);
  await fs.mkdir(outputDir, { recursive: true });

  const createdAt = new Date().toISOString();
  const job = {
    id,
    email,
    status: "queued",
    prompt: "已加入任务队列",
    createdAt,
    updatedAt: createdAt,
    lastOperationAt: createdAt,
    lastOperationType: options.nurture ? "nurture" : options.sessionOnly ? "session_only" : "initial_authorization",
    nurture: options.nurture === true,
    halfPriceMode: options.halfPriceMode === true,
    halfPriceCheckOnly: options.halfPriceMode === true && options.halfPriceCheckOnly === true,
    autoChangeEmail: options.halfPriceMode === true && options.halfPriceCheckOnly !== true && options.autoChangeEmail !== false,
    autoChangeEmailTier: options.autoChangeEmailTier === "long" ? "long" : "temp",
    halfPriceUsed: false,
    halfPriceUsedAt: null,
    shareToken: null,
    shareCreatedAt: null,
    shareProxyCountry: null,
    nurtureTags: options.nurture === true ? normalizeNurtureTags(options.nurtureTags) : [],
    nurtureStatus: options.nurture === true ? "pending" : null,
    nurtureLastKeepaliveAt: null,
    nurtureNextKeepaliveAt: null,
    nurtureKeepaliveCount: 0,
    nurtureLastError: null,
    nurtureLastAutoReloginAt: null,
    nurtureSubscription: null,
    clearOtherSessions: options.clearOtherSessions === true,
    otherSessionsCleared: false,
    exportedAt: null,
    skipPool: options.nurture === true || options.skipPool === true || options.sessionOnly === true,
    localBatchColor: (options.nurture === true || options.skipPool === true || options.sessionOnly === true) ? normalizeLocalBatchColor(options.localBatchColor) : null,
    localBatchId: (options.nurture === true || options.skipPool === true || options.sessionOnly === true) ? normalizeLocalBatchId(options.localBatchId) : null,
    sessionOnly: options.nurture === true || options.sessionOnly === true,
    poolGroupIds: options.poolGroupIds,
    forcePriority: options.forcePriority === true,
    sessionReady: false,
    completedAt: null,
    outputPath,
    sessionPath,
    checkpointPath,
    totpResultPath,
    passwordAddResultPath,
    emailChangeResultPath,
    logs: "",
    lastError: null,
    child: null,
    parserTail: "",
    resultSaved: false,
    loginMode,
    password,
    totpSecret,
    hasPasswordCredential: Boolean(password),
    hasTotpCredential: Boolean(totpSecret),
    proxyUrl,
    proxyProtected: Boolean(proxyUrl || autoProxy.isEnabled()),
    proxyIp: null,
    proxyCountry: extractProxyRegionFromUrl(proxyUrl) || (proxyUrl ? null : autoProxy.getRegion()),
    mailApiUrl,
    mailRequestBody,
    mailSeenCandidateKeys: new Set(),
    mailCandidateCounts: new Map(),
    mailStatus: mailApiUrl ? "baseline" : "manual",
    mailApiError: null,
    mailPollRunning: false,
    mailPollToken: null,
    mailOtpRequestedAt: null,
    currentPhone: null,
    phoneError: null,
    restartRequired: false,
    attempt: 1,
    runId: null,
    runMode: null,
    queuedMode: options.nurtureAuthorize ? "full" : (options.sessionOnly ? "session_only" : "full"),
    queuedAt: new Date().toISOString(),
    queuedStartPrompt: options.nurtureAuthorize
      ? "正在执行授权并自动绑定手机号"
      : (options.sessionOnly ? "正在建立网页登录会话" : "正在建立登录会话"),
    directTlsFallbackAttempted: false,
    fallbackInProgress: false,
    totpSetupSecret: null,
    totpSetupUri: null,
    totpSetupError: null,
    totpSetupResumesAuthorization: false,
    passwordAddError: null,
    passwordAddedAt: null,
    pendingNewPassword: null,
    passwordAddResumesAuthorization: false,
    ...blankEmailChangeState(),
    loginCheckpointAvailable: false,
    totpKnownEnabled: false,
    totpSetupAttempt: 0,
    totpResultLoading: false,
    proxyRiskRetryCount: 0,
    proxyConnectionFailureCount: 0,
    proxyRiskRestarting: false,
    proxySessionAttemptIds: new Set(),
    proxyAttemptParserTail: "",
    queueRunId: null,
    lastAuthAutomated: false,
    lastAuthAutomationReason: "尚未完成可验证的全自动登录",
    lastAuthAutomatedAt: null,
    lastAuthRequirements: null,
    authAutomationAttempt: null,
    autoRepairBlocked: false,
    autoRetryPaused: false,
    autoRepairBlockedReason: null,
    autoRepairBlockedAt: null,
    autoRepairLastAttemptAt: null,
    autoRepairLastSuccessAt: null,
    autoRepairLastError: null,
    autoRepairPendingAccountIds: [],
    autoRepairPendingBackend: null,
    autoRepairOperation: null,
    ...newSmsState(),
  };
  if (!job.sessionOnly) beginAuthorizationAutomationAttempt(job, "initial");
  jobs.set(id, job);
  await saveJobMetadata(job);
  scheduleQueuedJobs();
  return job;
}

function scheduleQueuedJobs() {
  if (shuttingDown || queueSchedulingPaused) return;
  const jobsToStart = selectQueuedJobsToStart([...jobs.values()], taskConcurrencyOptions());
  for (const job of jobsToStart) {
    const mode = job.queuedMode || "full";
    const queueRunId = crypto.randomUUID();
    job.queueRunId = queueRunId;
    job.status = mode === "refresh"
      ? "refreshing"
      : mode === "totp_setup"
        ? "totp_starting"
        : mode === "password_add"
          ? "password_add_starting"
          : mode === "change_email"
            ? "change_email_starting"
            : "starting";
    job.prompt = job.queuedStartPrompt || (mode === "refresh"
      ? "正在使用已有刷新令牌直接生成新授权"
      : mode === "totp_setup"
        ? "正在重新验证账号并准备设置 2FA"
        : mode === "password_add"
          ? "正在重新验证账号并准备添加密码"
          : mode === "change_email"
            ? "正在使用已保存的密码和 2FA 登录网页"
            : "正在建立登录会话");
    job.queuedAt = null;
    touch(job);
    void saveJobMetadata(job).catch(() => {});
    void prepareAndLaunchJob(job, mode, queueRunId);
  }
}

async function prepareAndLaunchJob(job, mode, queueRunId) {
  try {
    if (mode === "session_only") {
      job.sessionReady = false;
      await removePrivateFile(job.sessionPath);
    }
    if (["full", "session_only", "totp_setup", "password_add", "change_email"].includes(mode) && otpMailboxForJob(job).url) await loadMailboxBaseline(job);
    if (!isActive(job.status) || job.status === "queued" || job.queueRunId !== queueRunId) return;
    launchJob(job, { mode });
  } catch (error) {
    if (mode === "totp_setup") {
      restoreTotpSetupFailure(job, `准备 2FA 设置失败：${error.message}`);
    } else if (mode === "password_add") {
      restorePasswordAddFailure(job, `准备添加密码失败：${error.message}`);
    } else if (mode === "change_email") {
      restoreEmailChangeFailure(job, `准备换绑邮箱失败：${error.message}`);
    } else {
      failJob(job, `准备登录任务失败：${error.message}`);
    }
    scheduleQueuedJobs();
  }
}

function enqueueJob(job, mode, startPrompt) {
  job.queueRunId = null;
  job.status = "queued";
  job.prompt = "已加入任务队列";
  job.queuedMode = mode;
  job.queuedAt = new Date().toISOString();
  job.queuedStartPrompt = startPrompt;
  touch(job);
  void saveJobMetadata(job).catch(() => {});
  scheduleQueuedJobs();
}

function launchJob(job, options = {}) {
  const mode = options.mode || "full";
  if (mode === "full" && !job.authAutomationAttempt) {
    beginAuthorizationAutomationAttempt(job, "login");
  }
  const runId = crypto.randomUUID();
  job.runId = runId;
  job.runMode = mode;
  job.mailOtpRequestedAt = null;
  if ((mode === "session_only" || mode === "full") && !job.emailChangeRemotePending && !job.pendingNewEmail) {
    job.emailChangeError = null;
  }
  const args = mode === "refresh"
    ? [
        PROTOCOL_SCRIPT,
        "--refresh-sub2api",
        job.outputPath,
        "--sub2api-out",
        job.outputPath,
        "--verbose",
      ]
    : mode === "totp_setup"
      ? [
          PROTOCOL_SCRIPT,
          "--email",
          job.email,
          job.totpRotate ? "--rotate-totp" : "--setup-totp",
          "--totp-result",
          job.totpResultPath,
          ...(job.totpSetupResumesAuthorization ? ["--resume-checkpoint", job.checkpointPath] : []),
          "--verbose",
        ]
    : mode === "password_add"
      ? [
          PROTOCOL_SCRIPT,
          "--email",
          job.email,
          "--add-password",
          "--password-add-result",
          job.passwordAddResultPath,
          ...(job.passwordAddResumesAuthorization ? ["--resume-checkpoint", job.checkpointPath] : []),
          "--verbose",
        ]
    : mode === "change_email"
      ? [
          PROTOCOL_SCRIPT,
          "--email",
          job.email,
          "--change-email",
          "--email-change-result",
          job.emailChangeResultPath,
          "--email-change-session-in",
          job.sessionPath,
          "--email-change-session-out",
          job.sessionPath,
          "--verbose",
        ]
    : mode === "session_only"
      ? [
        PROTOCOL_SCRIPT,
        "--email",
        job.email,
        "--web-only",
        "--output-mode",
        "session",
        "--out",
        job.sessionPath,
        "--checkpoint",
        job.checkpointPath,
        ...(job.manualClearOtherSessions || (job.nurture && !job.halfPriceMode && job.clearOtherSessions && !job.otherSessionsCleared) ? ["--clear-other-sessions"] : []),
        "--verbose",
      ]
      : [
        PROTOCOL_SCRIPT,
        "--email",
        job.email,
        "--output-mode",
        "sub2api",
        "--sub2api-out",
        job.outputPath,
        "--checkpoint",
        job.checkpointPath,
        "--resume-checkpoint",
        job.checkpointPath,
        "--verbose",
      ];
  const effectiveProxyUrl = job.proxyUrl || autoProxy.resolveProxyUrl(job.proxyRegionOverride) || "";
  job.activeProxyUrl = effectiveProxyUrl || null;
  if (effectiveProxyUrl) {
    job.proxyProtected = true;
    job.proxyIp = null;
    job.proxyCountry = extractProxyRegionFromUrl(effectiveProxyUrl) || null;
  } else if (mode !== "change_email") {
    job.proxyIp = null;
    job.proxyCountry = null;
  }
  if (!job.proxyUrl && effectiveProxyUrl) {
    const regionMatch = /-region-([A-Z]{2})(?=-|$)/.exec(decodeURIComponent(new URL(effectiveProxyUrl).username));
    appendJobLog(
      job,
      `[proxy] 已启用 711Proxy 自动代理（地区：${regionMatch ? regionMatch[1] : "全球随机"}${job.proxyRegionOverride ? "，备用地区回退" : ""}，本次授权使用独立随机 IP 会话）。\n`,
    );
  }
  const child = spawn(process.execPath, args, {
    cwd: WORKSPACE_ROOT,
    env: {
      ...process.env,
      CHATGPT_LOGIN_PASSWORD: job.password || "",
      CHATGPT_TOTP_SECRET: job.totpSecret || "",
      CHATGPT_NEW_PASSWORD: mode === "password_add" ? job.pendingNewPassword || "" : "",
      CHATGPT_NEW_EMAIL: mode === "change_email" ? job.pendingNewEmail || "" : "",
      CHATGPT_NEW_MAIL_API_URL: mode === "change_email" ? job.pendingNewMailApiUrl || "" : "",
      CHATGPT_NEW_MAIL_REQUEST_BODY: mode === "change_email" ? job.pendingNewMailRequestBody || "" : "",
      CHATGPT_PROXY_URL: effectiveProxyUrl,
      CHATGPT_PROXY_EXPLICIT: job.proxyUrl ? "1" : "",
      CHATGPT_PROXY_MAX_ATTEMPTS: String(Math.max(0, MAX_PROXY_RISK_RETRIES - (job.proxyRiskRetryCount || 0))),
      TOSUB2_TLS_PROFILE:
        String(process.env.TOSUB2_TLS_PROFILE || "").trim()
        || (!effectiveProxyUrl ? String(options.tlsProfile || DEFAULT_TLS_PROFILE) : ""),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  job.child = child;

  child.stdout.on("data", (chunk) => {
    if (job.runId === runId) consumeOutput(job, chunk.toString("utf8"));
  });
  child.stderr.on("data", (chunk) => {
    if (job.runId === runId) consumeOutput(job, chunk.toString("utf8"));
  });
  child.on("error", (error) => {
    void withEmailJobLock(job.email, async () => {
      if (job.runId !== runId) return;
      if (mode === "totp_setup") restoreTotpSetupFailure(job, `无法启动 2FA 设置进程：${error.message}`);
      else if (mode === "password_add") restorePasswordAddFailure(job, `无法启动添加密码进程：${error.message}`);
      else if (mode === "change_email") restoreEmailChangeFailure(job, `无法启动换绑进程：${error.message}`);
      else failJob(job, `无法启动登录进程：${error.message}`);
    });
  });
  child.on("close", (code, signal) => {
    const secondary = mode === "change_email" ? job.pendingNewEmail : "";
    void withEmailPairLock(job.email, secondary, () => handleChildClose(job, { code, signal, mode, runId }))
      .catch((error) => {
        handleChildCloseFailure(job, mode, runId, error);
      });
  });
}

async function handleChildClose(job, { code, signal, mode, runId }) {
  if (job.runId !== runId) return;
  stopMailPolling(job);
  job.child = null;
  if (mode === "totp_setup") {
    await finishTotpSetup(job, code, signal);
    scheduleQueuedJobs();
    return;
  }
  if (mode === "password_add") {
    await finishPasswordAdd(job, code, signal);
    scheduleQueuedJobs();
    return;
  }
  if (mode === "change_email") {
    await finishEmailChange(job, code, signal);
    scheduleQueuedJobs();
    return;
  }
  if (mode === "session_only") {
    const wasManualClear = Boolean(job.manualClearOtherSessions);
    job.manualClearOtherSessions = false;
    if (code === 0 && job.sessionReady && (await fileExists(job.sessionPath))) {
      job.loginCheckpointAvailable = false;
      job.status = "completed";
      const completedAt = new Date().toISOString();
      job.completedAt = completedAt;
      if (job.nurture) {
        if (job.halfPriceMode || job.halfPriceCheckOnly || job.halfPriceUsed || isJobExported(job)) {
          job.nurtureStatus = "stopped";
          job.nurtureLastKeepaliveAt = completedAt;
          job.nurtureNextKeepaliveAt = null;
          job.nurtureLastError = null;
          job.prompt = wasManualClear
            ? "已清空其他设备会话并重新建立干净会话"
            : job.halfPriceMode
              ? "登录完成，正在查验半价资格（半价池不保活）"
              : "已导出/已使用账号会话已就绪（已关闭保活）";
        } else {
          job.nurtureStatus = "alive";
          job.nurtureLastKeepaliveAt = completedAt;
          job.nurtureNextKeepaliveAt = sessionKeepalive.nextKeepaliveAt();
          job.nurtureLastError = null;
          job.prompt = wasManualClear
            ? "已清空其他设备会话并进入 1 小时保活"
            : "养号会话已就绪，每 1 小时自动同步保活";
        }
      } else {
        job.prompt = wasManualClear ? "已清空其他设备会话并重新获取 Session" : "Session 获取完成，可以复制 Session JSON";
      }
      touch(job);
      await saveJobMetadata(job);
      if (job.nurture) {
        void runPostSessionLoginChecks(job).catch(() => {});
      } else if (job.sessionReady) {
        void sessionKeepalive.refreshSubscription(job).catch(() => {});
      }
      scheduleQueuedJobs();
      return;
    }
    if (job.nurture && job.nurtureStatus === "relogin") {
      job.nurtureStatus = "expired";
      job.nurtureLastError = "后台自动重登未完成，请手动重新登录";
    }
    if (job.status !== "failed") failJob(job, signal ? `网页登录进程被 ${signal} 终止` : `网页登录进程退出，代码 ${code ?? "未知"}`);
    scheduleQueuedJobs();
    return;
  }
  if (["canceled", "reauth_required"].includes(job.status)) {
    await finishSub2ApiAutoRepairFailure(job);
    scheduleQueuedJobs();
    return;
  }
  if (code === 0 && job.resultSaved && (await fileExists(job.outputPath))) {
    if (mode === "full") completeAuthorizationAutomationAttempt(job);
    job.loginCheckpointAvailable = false;
    job.status = "completed";
    const completedAt = new Date().toISOString();
    job.completedAt = completedAt;
    const hasSession = await fileExists(job.sessionPath);
    if (hasSession) job.sessionReady = true;
    if (job.nurture) {
      if (hasSession) {
        job.nurtureStatus = "alive";
        job.nurtureLastKeepaliveAt = completedAt;
        job.nurtureNextKeepaliveAt = sessionKeepalive.nextKeepaliveAt();
        job.nurtureLastError = null;
      }
      if (job.currentPhone) {
        job.nurtureTags = normalizeNurtureTags([
          ...(job.nurtureTags || []).filter((tag) => tag !== "未接码"),
          "已接码",
        ]);
      }
      job.prompt = job.currentPhone
        ? "授权与自动绑手机号完成，已保留在养号池并继续每 1 小时保活"
        : "授权完成，已保留在养号池并继续每 1 小时保活";
    } else {
      job.prompt = "授权完成，可以下载导入文件";
    }
    touch(job);
    await saveJobMetadata(job);
    if (job.sessionReady) {
      void sessionKeepalive.refreshSubscription(job).catch(() => {});
    }
    await finishSub2ApiAutoRepairSuccess(job);
    scheduleQueuedJobs();
    return;
  }
  if (job.status !== "failed") {
    if (await fileExists(job.checkpointPath)) {
      markResumeAvailable(job, signal ? `登录进程被 ${signal} 终止` : "登录流程中断");
    } else {
      failJob(job, signal ? `登录进程被 ${signal} 终止` : `登录进程退出，代码 ${code ?? "未知"}`);
    }
  }
  await finishSub2ApiAutoRepairFailure(job);
  scheduleQueuedJobs();
}

async function runDirectHalfPriceEmailChange(job, promoLabel) {
  const poolTier = job.autoChangeEmailTier === "long" ? "long" : "temp";
  const claimed = await emailPool.claim({
    jobId: job.id,
    currentEmail: job.email,
    blockedEmails: [...jobs.values()].map((item) => item.email),
    tier: poolTier,
  });
  if (!claimed) {
    throw new Error(poolTier === "long" ? "邮箱池没有可分配的长效邮箱" : "邮箱池没有可分配的临时邮箱");
  }
  const previousEmail = job.email;
  job.pendingNewEmail = claimed.email;
  job.pendingNewMailApiUrl = claimed.mailApiUrl;
  job.pendingNewMailRequestBody = claimed.mailRequestBody || "";
  job.emailChangeError = null;
  job.emailChangeReviewAt = null;
  job.emailChangeRemotePending = false;
  job.emailChangeFromPool = true;
  job.emailChangeResumesAuthorization = false;
  job.status = "change_email";
  recordJobOperation(job, "change_email");
  job.prompt = `已确认半价资格（${promoLabel}），正在复用当前会话直接换绑邮箱`;
  appendJobLog(job, `[halfprice] 已确认半价资格（${promoLabel}），正在复用当前会话与原代理直接发起换绑邮箱（不排队、不重登）。\n`);
  touch(job);
  await saveJobMetadata(job);

  const outcome = await changeEmailWithSavedSession({
    sessionPath: job.sessionPath,
    oldEmail: previousEmail,
    newEmail: claimed.email,
    mailApiUrl: claimed.mailApiUrl,
    mailRequestBody: claimed.mailRequestBody || "",
    proxyUrl: job.proxyUrl || undefined,
  });

  if (job.deleted) {
    await emailPool.release(claimed.email, job.id).catch(() => {});
    return;
  }

  if (outcome.ok) {
    const resultPayload = {
      version: 1,
      old_email: previousEmail,
      new_email: claimed.email,
      changed_at: new Date().toISOString(),
      manual_otp: false,
    };
    await fs.writeFile(job.emailChangeResultPath, JSON.stringify(resultPayload, null, 2) + "\n", { mode: 0o600 });
    await finishEmailChange(job, 0, null);
    return;
  }

  if (["reauth_required", "web_session_missing", "missing_session"].includes(outcome.status)) {
    await emailPool.release(claimed.email, job.id).catch(() => {});
    clearEmailChangeAttempt(job);
    job.status = "completed";
    appendJobLog(job, `[halfprice] 当前会话需重新认证（${outcome.status}），自动回退到标准换绑流程。\n`);
    touch(job);
    await saveJobMetadata(job);
    await withEmailJobLock(job.email, () => startEmailChange(job, { usePool: true, poolTier }));
    return;
  }

  if (outcome.status === "email_already_linked") {
    await emailPool.block(claimed.email, job.id).catch(() => {});
  } else {
    await emailPool.release(claimed.email, job.id).catch(() => {});
  }
  if (outcome.status === "begin_forbidden") {
    job.emailChangeReviewAt = Date.now() + 25 * 3_600_000;
  }
  job.emailChangeError = emailChangeStatusText(outcome.status || "exception");
  job.prompt = outcome.status === "begin_forbidden"
    ? "换绑受风控冷却，已保留当前会话与 1 小时保活"
    : "本次换绑未完成，请核对原因后重试";
  job.status = "completed";
  appendJobLog(job, `[halfprice] 直接换绑未完成：${job.emailChangeError}。\n`);
  clearEmailChangeAttempt(job);
  touch(job);
  await saveJobMetadata(job);
}

async function runPostSessionLoginChecks(job) {
  if (!job || job.deleted || !job.nurture || !job.sessionReady) return;
  const outcome = await sessionKeepalive.refreshSubscription(job);
  if (job.deleted) return;
  const sub = job.nurtureSubscription;
  if (sub?.isHalfPrice) {
    job.nurtureTags = normalizeNurtureTags([
      ...(job.nurtureTags || []).filter((tag) => tag !== "无半价"),
      "半价资格",
    ]);
  } else if (outcome.ok && job.halfPriceMode) {
    job.nurtureTags = normalizeNurtureTags([
      ...(job.nurtureTags || []).filter((tag) => tag !== "半价资格"),
      "无半价",
    ]);
    if (job.halfPriceCheckOnly) {
      job.nurtureStatus = "stopped";
      job.nurtureNextKeepaliveAt = null;
      job.prompt = "已查验：当前账号无半价资格（未开启保活）";
    } else {
      job.prompt = "已查验：当前账号无半价资格，未执行换绑";
    }
    touch(job);
    await saveJobMetadata(job);
    return;
  }

  if (job.halfPriceMode && sub?.isHalfPrice) {
    const promoLabel = sub.eligiblePromo?.label || "50% off";
    if (job.halfPriceCheckOnly) {
      job.nurtureStatus = "stopped";
      job.nurtureNextKeepaliveAt = null;
      job.prompt = `已查验：具备半价资格（${promoLabel}），未开启保活`;
      touch(job);
      await saveJobMetadata(job);
      return;
    }
    if (job.autoChangeEmail && !job.emailRenamedFrom) {
      try {
        await withEmailJobLock(job.email, () => runDirectHalfPriceEmailChange(job, promoLabel));
      } catch (error) {
        job.emailChangeError = `已确认半价资格，但自动换绑未启动：${error?.message || "请检查邮箱池后手动换绑"}`;
        job.prompt = "已确认半价资格，请检查邮箱池后手动换绑";
        touch(job);
        await saveJobMetadata(job);
      }
      return;
    }
    job.prompt = `半价资格已确认（${promoLabel}）`;
  }
  touch(job);
  await saveJobMetadata(job);
}

function handleChildCloseFailure(job, mode, runId, error) {
  if (job.runId !== runId && !(["totp_setup", "password_add", "change_email"].includes(mode) && job.runId === null)) return;
  const message = `收尾处理失败：${error.message}`;
  if (mode === "totp_setup") {
    job.status = "completed";
    job.prompt = "原授权文件仍然可用，2FA 密钥尚未完成安全保存";
    job.totpSetupError = `${message}；已保留 2FA 结果文件，请重试保存`;
    job.runMode = null;
    job.runId = null;
  } else if (mode === "password_add") {
    restorePasswordAddFailure(job, message);
  } else if (mode === "change_email") {
    restoreEmailChangeFailure(job, message);
  } else {
    failJob(job, message);
  }
  touch(job);
  void saveJobMetadata(job).catch(() => {});
  scheduleQueuedJobs();
}

async function retryJob(job, options = {}) {
  if (!["failed", "canceled", "reauth_required", "resume_available"].includes(job.status)) {
    throw httpError(409, "当前任务不需要重新授权");
  }
  const retryingSecurityCheck = Boolean(job.securityCheckRequired);
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = normalizeProxyUrl(options.proxyUrl);
    const persisted = await saveStoredLoginCredentials(job.email, job);
  }
  const resumingCheckpoint = !job.sessionOnly && (job.status === "resume_available"
    || (retryingSecurityCheck && await fileExists(job.checkpointPath)));
  stopMailPolling(job);
  if (resumingCheckpoint || (job.smsClient?.retainsSession && job.smsClient.hasTicket?.())) stopSmsPolling(job);
  else releaseSmsNumber(job, "idle");
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  const startPrompt = retryingSecurityCheck && resumingCheckpoint
    ? "正在使用已有登录状态重试手机号绑定"
    : "正在重新建立登录会话";
  job.lastError = null;
  job.mailApiError = null;
  job.smsError = null;
  job.totpSetupError = null;
  job.passwordAddError = null;
  if (!job.emailChangeRemotePending && !job.pendingNewEmail) job.emailChangeError = null;
  job.proxyRegionOverride = null;
  job.parserTail = "";
  job.completedAt = null;
  job.currentPhone = resumingCheckpoint ? (job.currentPhone || job.smsNumber) : null;
  job.phoneError = null;
  job.securityCheckRequired = false;
  job.restartRequired = false;
  job.attempt += 1;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.mailCandidateCounts.clear();
  clearAutoRepairBlock(job);
  job.autoRepairOperation = null;
  job.autoRepairPendingAccountIds = [];
  job.autoRepairPendingBackend = null;
  if (!job.sessionOnly) beginAuthorizationAutomationAttempt(job, "manual_retry");
  recordJobOperation(job, job.sessionOnly ? "session_only" : resumingCheckpoint ? "resume" : "reauthorize");
  appendJobLog(
    job,
    retryingSecurityCheck
      ? `\n[retry] 开始第 ${job.attempt} 次手动重试；优先复用已有登录检查点。\n`
      : `\n[retry] 开始第 ${job.attempt} 次授权登录。\n`,
  );
  enqueueJob(job, job.sessionOnly ? "session_only" : "full", job.sessionOnly ? "正在重新获取网页 Session" : startPrompt);
}

async function regenerateJob(job, options = {}) {
  if (job.status !== "completed" || !job.resultSaved) {
    throw httpError(409, "只能为已经完成的任务重新生成授权");
  }
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = normalizeProxyUrl(options.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  job.lastError = null;
  job.mailApiError = null;
  job.smsError = null;
  job.totpSetupError = null;
  job.passwordAddError = null;
  if (!job.emailChangeRemotePending && !job.pendingNewEmail) job.emailChangeError = null;
  job.proxyRegionOverride = null;
  job.parserTail = "";
  job.currentPhone = null;
  job.phoneError = null;
  releaseSmsNumber(job, "idle");
  job.restartRequired = false;
  job.completedAt = null;
  job.attempt += 1;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  recordJobOperation(job, "reauthorize");
  appendJobLog(job, `\n[refresh] 第 ${job.attempt} 次生成：优先使用已有刷新令牌。\n`);
  enqueueJob(job, "refresh", "正在使用已有刷新令牌直接生成新授权");
}

async function forceReloginJob(job, options = {}, context = {}) {
  if (!canForceRelogin(job)) {
    throw httpError(409, "当前任务正在进行中，不能重新登录");
  }
  await reloadMissingJobCredentials(job);
  if (!canForceRelogin(job)) {
    throw httpError(409, "当前任务正在进行中，不能重新登录");
  }
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = normalizeProxyUrl(options.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  await Promise.all([
    removePrivateFile(job.checkpointPath),
    removePrivateFile(job.totpResultPath),
  ]);
  job.loginCheckpointAvailable = false;
  job.lastError = null;
  job.mailApiError = null;
  job.smsError = null;
  job.totpSetupError = null;
  job.passwordAddError = null;
  if (!job.emailChangeRemotePending && !job.pendingNewEmail) job.emailChangeError = null;
  job.proxyRegionOverride = null;
  job.parserTail = "";
  job.completedAt = null;
  job.currentPhone = null;
  job.phoneError = null;
  job.securityCheckRequired = false;
  job.restartRequired = false;
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupError = null;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.mailCandidateCounts.clear();
  job.attempt += 1;
  if (!context.autoRepair) {
    clearAutoRepairBlock(job);
    job.autoRepairPendingAccountIds = [];
    job.autoRepairPendingBackend = null;
  }
  job.autoRepairOperation = context.autoRepair || null;
  if (context.autoRepair) {
    job.autoRepairLastAttemptAt = new Date().toISOString();
    job.autoRepairLastError = null;
    job.autoRepairPendingAccountIds = [...new Set(context.autoRepair.accountIds || [])];
    job.autoRepairPendingBackend = context.autoRepair.backend || null;
  }
  if (!job.sessionOnly) beginAuthorizationAutomationAttempt(job, context.autoRepair ? "sub2api_monitor" : "manual_relogin");
  recordJobOperation(job, job.sessionOnly ? "session_only" : context.autoRepair ? "automatic_relogin" : "relogin");
  appendJobLog(job, job.sessionOnly ? `\n[session] 第 ${job.attempt} 次网页登录：仅获取 Session，不执行 Codex OAuth。\n` : `\n[relogin] 第 ${job.attempt} 次授权：跳过刷新令牌并强制重新登录。\n`);
  if (job.hasTotpCredential && !job.totpSecret) {
    appendJobLog(job, "[mfa] 本地未能读取已记录的 2FA 密钥，遇到 2FA 时需要手动输入验证码。\n");
  }
  enqueueJob(job, job.sessionOnly ? "session_only" : "full", job.sessionOnly ? "正在重新建立网页登录会话" : "正在强制重新登录并完成授权");
}

async function reloadMissingJobCredentials(job) {
  if (
    (job.password || !job.hasPasswordCredential)
    && (job.totpSecret || !job.hasTotpCredential)
    && job.proxyUrl
  ) return;
  const stored = await loadStoredLoginCredentials(job.email);
  job.password ||= stored.password;
  job.totpSecret ||= stored.totpSecret;
  job.proxyUrl ||= stored.proxyUrl;
  if (job.password) job.hasPasswordCredential = true;
  if (job.totpSecret) job.hasTotpCredential = true;
  if (stored.password || stored.totpSecret || stored.proxyUrl) {
    await saveStoredLoginCredentials(job.email, job);
  }
}

async function startTotpSetup(job, options = {}) {
  if (!canSetupTotp(job)) {
    throw httpError(409, "只能为已完成授权，或已保存邮箱登录检查点且尚未设置 2FA 的账号设置 2FA");
  }
  if (job.totpSecret || job.hasTotpCredential) {
    throw httpError(409, "该账号已经保存了 2FA 密钥，无需重复设置");
  }
  if (job.totpKnownEnabled) {
    throw httpError(409, "该账号已经启用 2FA，但本地没有它的原始密钥，无法重复创建");
  }
  const resumeAuthorization = !job.resultSaved;
  if (resumeAuthorization && !(await fileExists(job.checkpointPath))) {
    job.loginCheckpointAvailable = false;
    throw httpError(409, "邮箱登录检查点已丢失，请先重新登录");
  }
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = normalizeProxyUrl(options.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.currentPhone = null;
  job.phoneError = null;
  await removePrivateFile(job.totpResultPath);
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupError = null;
  job.totpSetupAttempt = (job.totpSetupAttempt || 0) + 1;
  job.totpSetupResumesAuthorization = resumeAuthorization;
  job.totpRotate = false;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.lastError = null;
  job.mailApiError = null;
  job.smsError = null;
  job.totpSetupError = null;
  job.passwordAddError = null;
  if (!job.emailChangeRemotePending && !job.pendingNewEmail) job.emailChangeError = null;
  job.proxyRegionOverride = null;
  job.parserTail = "";
  recordJobOperation(job, "setup_2fa");
  appendJobLog(job, `\n[2fa] 开始第 ${job.totpSetupAttempt} 次 2FA 设置，原授权文件保持不变。\n`);
  enqueueJob(job, "totp_setup", "正在重新验证账号并准备设置 2FA");
}

async function startTotpRotate(job, options = {}) {
  if (!canRotateTotp(job)) {
    throw httpError(409, "当前任务状态不支持在线更换 2FA");
  }
  await reloadMissingJobCredentials(job);
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = normalizeProxyUrl(options.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.currentPhone = null;
  job.phoneError = null;
  await removePrivateFile(job.totpResultPath);
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupError = null;
  job.totpSetupAttempt = (job.totpSetupAttempt || 0) + 1;
  job.totpSetupResumesAuthorization = false;
  job.totpRotate = true;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.lastError = null;
  job.mailApiError = null;
  job.smsError = null;
  job.passwordAddError = null;
  if (!job.emailChangeRemotePending && !job.pendingNewEmail) job.emailChangeError = null;
  job.proxyRegionOverride = null;
  job.parserTail = "";
  recordJobOperation(job, "rotate_2fa");
  appendJobLog(job, `\n[2fa-rotate] 开始第 ${job.totpSetupAttempt} 次在线更换 2FA（自动关闭旧 2FA 并绑定新密钥）。\n`);
  enqueueJob(job, "totp_setup", "正在重新验证账号并准备更换 2FA");
}

async function startClearOtherSessions(job, options = {}) {
  if (!canForceRelogin(job)) {
    throw httpError(409, "当前任务正在执行中，无法清空其他会话");
  }
  await reloadMissingJobCredentials(job);
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = normalizeProxyUrl(options.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.currentPhone = null;
  job.phoneError = null;
  job.attempt += 1;
  job.lastError = null;
  job.mailApiError = null;
  job.smsError = null;
  job.parserTail = "";
  job.manualClearOtherSessions = true;
  recordJobOperation(job, "clear_sessions");
  appendJobLog(job, "\n[session] 用户手动触发清空其他会话：将执行全设备注销并用账密/2FA重新登录。\n");
  enqueueJob(job, "session_only", "正在清空其他设备会话并重新登录");
}

async function startPasswordAdd(job, options = {}) {
  if (!canAddPassword(job)) {
    throw httpError(409, "只能为已完成授权，或已保存邮箱登录检查点且尚未保存密码的账号添加密码");
  }
  const resumeAuthorization = !job.resultSaved;
  if (resumeAuthorization && !(await fileExists(job.checkpointPath))) {
    job.loginCheckpointAvailable = false;
    throw httpError(409, "邮箱登录检查点已丢失，请先重新登录");
  }
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = normalizeProxyUrl(options.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.currentPhone = null;
  job.phoneError = null;
  await removePrivateFile(job.passwordAddResultPath);
  job.pendingNewPassword = generateStrongPassword();
  job.passwordAddResumesAuthorization = resumeAuthorization;
  job.passwordAddError = null;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.lastError = null;
  job.mailApiError = null;
  job.smsError = null;
  job.totpSetupError = null;
  job.passwordAddError = null;
  if (!job.emailChangeRemotePending && !job.pendingNewEmail) job.emailChangeError = null;
  job.proxyRegionOverride = null;
  job.parserTail = "";
  recordJobOperation(job, "add_password");
  appendJobLog(job, "\n[password-add] 开始为无密码账号添加密码，新密码不会写入协议日志。\n");
  enqueueJob(job, "password_add", "正在重新验证账号并准备添加密码");
}

function generateStrongPassword() {
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digits = "23456789";
  const symbols = "!@#%_";
  const all = `${lower}${upper}${digits}${symbols}`;
  const chars = [
    lower[crypto.randomInt(lower.length)],
    upper[crypto.randomInt(upper.length)],
    digits[crypto.randomInt(digits.length)],
    symbols[crypto.randomInt(symbols.length)],
  ];
  while (chars.length < 18) chars.push(all[crypto.randomInt(all.length)]);
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const target = crypto.randomInt(index + 1);
    [chars[index], chars[target]] = [chars[target], chars[index]];
  }
  return chars.join("");
}

async function finishPasswordAdd(job, code, signal) {
  let result = null;
  try {
    result = JSON.parse(await fs.readFile(job.passwordAddResultPath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") job.passwordAddError = `添加密码结果无法读取：${error.message}`;
  }

  if (
    result?.version === 1
    && String(result.email || "").toLowerCase() === job.email.toLowerCase()
    && typeof result.password === "string"
    && result.password === job.pendingNewPassword
  ) {
    job.password = result.password;
    job.hasPasswordCredential = true;
    job.loginMode = "password";
    job.passwordAddedAt = result.added_at || new Date().toISOString();
    const persisted = await saveStoredLoginCredentials(job.email, job);
    job.passwordAddError = persisted
      ? null
      : "当前系统不支持持久凭据存储，新密码仅在本次服务运行期间可用";
    job.prompt = persisted
      ? job.passwordAddResumesAuthorization
        ? "密码添加成功，可以继续未完成的 Codex 授权"
        : "密码添加成功，账号原始信息已经更新"
      : "密码添加成功，但新密码未能持久保存";
    appendJobLog(job, persisted
      ? "[password-add] 密码添加成功，新密码已安全保存，未写入协议日志。\n"
      : "[password-add] 密码添加成功，但当前系统不支持持久保存新密码。\n");
    if (persisted) await removePrivateFile(job.passwordAddResultPath);
  } else {
    job.prompt = job.passwordAddResumesAuthorization
      ? "本次添加密码未完成，原登录检查点仍可继续"
      : "原授权文件仍可使用，本次添加密码未完成";
    job.passwordAddError ||= signal
      ? `添加密码进程被 ${signal} 终止`
      : `添加密码进程退出，代码 ${code ?? "未知"}`;
    await removePrivateFile(job.passwordAddResultPath);
  }

  job.status = job.passwordAddResumesAuthorization ? "resume_available" : "completed";
  job.lastError = job.passwordAddResumesAuthorization
    ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权"
    : null;
  job.runMode = null;
  job.runId = null;
  job.pendingNewPassword = null;
  job.passwordAddResumesAuthorization = false;
  touch(job);
  await saveJobMetadata(job);
}

function restorePasswordAddFailure(job, message) {
  const resumeAuthorization = Boolean(job.passwordAddResumesAuthorization);
  job.status = resumeAuthorization ? "resume_available" : "completed";
  job.prompt = resumeAuthorization
    ? "本次添加密码未完成，原登录检查点仍可继续"
    : "原授权文件仍可使用，本次添加密码未完成";
  job.passwordAddError = message;
  job.lastError = resumeAuthorization ? "点击继续流程可恢复 Codex 授权" : null;
  job.runMode = null;
  job.runId = null;
  job.pendingNewPassword = null;
  job.passwordAddResumesAuthorization = false;
  job.child?.kill("SIGTERM");
  job.child = null;
  touch(job);
  void removePrivateFile(job.passwordAddResultPath).catch(() => {});
  void saveJobMetadata(job).catch(() => {});
}

function blankEmailChangeState() {
  return {
    pendingNewEmail: null,
    pendingNewMailApiUrl: null,
    pendingNewMailRequestBody: "",
    emailChangeError: null,
    emailChangeReviewAt: null,
    emailChangeRemotePending: false,
    emailRenamedFrom: null,
    emailChangeResumesAuthorization: false,
    emailChangeFromPool: false,
    emailChangeSourceMailApiUrl: null,
    emailChangeSourceMailRequestBody: "",
  };
}

function restoredEmailChangeState(metadata = {}) {
  const pendingEmail = isEmail(metadata.pending_new_email) ? metadata.pending_new_email : null;
  const emailRenamedFrom = isEmail(metadata.email_renamed_from) ? metadata.email_renamed_from : null;
  const emailChangeRemotePending = Boolean(metadata.email_change_remote_pending);
  const rawError = typeof metadata.email_change_error === "string" ? metadata.email_change_error.trim() : "";
  const isStalePostRenameError = Boolean(
    rawError
    && emailRenamedFrom
    && !emailChangeRemotePending
    && !/凭据|Session|远程|重复/i.test(rawError),
  );
  const normalizedError = !rawError || rawError === "用户取消了本次换绑" || isStalePostRenameError
    ? null
    : rawError;
  return {
    pendingNewEmail: pendingEmail,
    pendingNewMailApiUrl: validateMailApiUrl(metadata.pending_new_mail_api_url) ? metadata.pending_new_mail_api_url : null,
    pendingNewMailRequestBody: typeof metadata.pending_new_mail_request_body === "string" ? metadata.pending_new_mail_request_body : "",
    emailChangeReviewAt: Number.isSafeInteger(metadata.email_change_review_at) ? metadata.email_change_review_at : null,
    emailChangeError: normalizedError
      || (String(metadata.status || "").startsWith("change_email") || metadata.queued_mode === "change_email"
        ? "服务重启时换绑未完成，请重新发起"
        : null),
    emailChangeRemotePending,
    emailRenamedFrom,
    emailChangeResumesAuthorization: false,
    emailChangeFromPool: Boolean(metadata.email_change_from_pool),
    emailChangeSourceMailApiUrl: validateMailApiUrl(metadata.email_change_source_mail_api_url) ? metadata.email_change_source_mail_api_url : null,
    emailChangeSourceMailRequestBody: typeof metadata.email_change_source_mail_request_body === "string" ? metadata.email_change_source_mail_request_body : "",
  };
}

async function publishEmailChange(job, oldEmail) {
  return { updated: false, unbound: true, oldEmail, email: job.email };
}

async function startEmailChange(job, body = {}) {
  if (body.retryRemote === true || body.retryApply === true) {
    if (!isTerminalStatus(job.status)) throw httpError(409, "账号仍在执行其他操作，完成或取消后再重试");
    if (!job.emailChangeRemotePending && !job.pendingNewEmail && !(await fileExists(job.emailChangeResultPath))) {
      throw httpError(409, "这个账号没有待完成的邮箱换绑");
    }
    await finishEmailChange(job, 0, null, { fromStoredResult: true });
    return;
  }
  if (!canChangeEmail(job)) throw httpError(409, "账号仍在执行其他操作，完成或取消后再换绑邮箱");
  const usePool = body.usePool === true;
  let claimed = null;
  let newEmail = String(body.newEmail || "").trim();
  let mailRequestBody = typeof body.mailRequestBody === "string" ? body.mailRequestBody : "";
  let mailApiUrl = String(body.mailApiUrl || "").trim();
  if (usePool) {
    const requestedTier = body.poolTier === "long" || body.poolTier === "temp" ? body.poolTier : null;
    claimed = await emailPool.claim({
      jobId: job.id,
      currentEmail: job.email,
      blockedEmails: [...jobs.values()].map((item) => item.email),
      tier: requestedTier,
    });
    if (!claimed) {
      throw httpError(409, requestedTier === "long" ? "邮箱池没有可分配的长效邮箱" : requestedTier === "temp" ? "邮箱池没有可分配的临时邮箱" : "邮箱池没有可分配的邮箱");
    }
    newEmail = claimed.email;
    mailApiUrl = claimed.mailApiUrl;
    mailRequestBody = claimed.mailRequestBody;
  }
  try {
  if (!isEmail(newEmail)) throw httpError(400, "请输入有效的新邮箱");
  if (newEmail.toLowerCase() === job.email.toLowerCase()) throw httpError(400, "新邮箱与当前邮箱相同");
  if (Buffer.byteLength(mailRequestBody) > MAX_MAIL_REQUEST_BODY_BYTES) throw httpError(400, "新邮箱取码请求内容过长");
  if ((usePool || mailApiUrl) && !validateMailApiUrl(mailApiUrl)) throw httpError(400, "新邮箱取码地址必须是 HTTP 或 HTTPS");
  if (!mailApiUrl && mailRequestBody.trim()) throw httpError(400, "填写取码 POST 内容时，请同时填写新邮箱取码地址");
  const duplicate = findJobByEmail(newEmail);
  if (duplicate && duplicate.id !== job.id) throw httpError(409, "新邮箱已经对应另一个本地账号，请先处理重复账号");
  const resumeAuthorization = Boolean(!job.sessionOnly && job.loginCheckpointAvailable && !job.resultSaved);
  if (!job.resultSaved && !job.sessionReady && !resumeAuthorization && !job.password && !job.hasPasswordCredential && !job.mailApiUrl) {
    throw httpError(409, "缺少密码、收码地址或登录检查点，无法登录后换绑");
  }
  if (Object.hasOwn(body, "proxyUrl")) {
    job.proxyUrl = normalizeProxyUrl(body.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.currentPhone = null;
  job.phoneError = null;
  await removePrivateFile(job.emailChangeResultPath);
  job.pendingNewEmail = newEmail;
  job.pendingNewMailApiUrl = mailApiUrl;
  job.pendingNewMailRequestBody = mailApiUrl ? mailRequestBody : "";
  job.emailChangeError = null;
  job.emailChangeReviewAt = null;
  job.emailChangeRemotePending = false;
  job.emailChangeFromPool = Boolean(claimed);
  const sourceMailbox = job.mailApiUrl ? null : await emailPool.mailboxFor(job.email);
  job.emailChangeSourceMailApiUrl = sourceMailbox?.mailApiUrl || null;
  job.emailChangeSourceMailRequestBody = sourceMailbox?.mailRequestBody || "";
  job.emailChangeResumesAuthorization = resumeAuthorization;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.lastError = null;
  job.mailApiError = null;
  job.smsError = null;
  job.totpSetupError = null;
  job.passwordAddError = null;
  if (!job.emailChangeRemotePending && !job.pendingNewEmail) job.emailChangeError = null;
  job.proxyRegionOverride = null;
  job.parserTail = "";
  await reloadMissingJobCredentials(job);
  if (!job.password) throw httpError(409, "换绑使用已保存的密码和 2FA 登录网页，当前账号没有可用密码");
  recordJobOperation(job, "change_email");
  appendJobLog(job, claimed
    ? "\n[email-change] 已从邮箱池分配新邮箱，开始换绑。邮箱地址、取码地址和验证码不会写入协议日志。\n"
    : "\n[email-change] 开始换绑邮箱。新邮箱地址、取码地址和验证码不会写入协议日志。\n");
  enqueueJob(job, "change_email", "正在使用已保存的密码和 2FA 登录网页");
  } catch (error) {
    if (claimed) await emailPool.release(claimed.email, job.id);
    throw error;
  }
}

async function finishEmailChange(job, code, signal, options = {}) {
  const resumeAuthorization = Boolean(!job.sessionOnly && job.emailChangeResumesAuthorization);
  let result = null;
  try {
    result = JSON.parse(await fs.readFile(job.emailChangeResultPath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT" && !job.emailChangeError) job.emailChangeError = "换绑结果无法读取";
  }
  const oldEmail = String(job.email || "");
  const expectedNewEmail = String(result?.new_email || job.pendingNewEmail || "").trim();
  if (result?.version === 1 && isEmail(expectedNewEmail) && job.email.toLowerCase() === expectedNewEmail.toLowerCase()) {
    if (job.emailChangeRemotePending && job.emailRenamedFrom) await publishRenamedEmail(job, job.emailRenamedFrom);
    if (!job.emailChangeRemotePending) job.emailChangeError = null;
    await refreshChangedSession(job);
    await emailPool.consume(expectedNewEmail, job.id, job.emailRenamedFrom || job.email);
    clearEmailChangeAttempt(job);
    touch(job);
    await saveJobMetadata(job);
    await removePrivateFile(job.emailChangeResultPath);
    return;
  }
  const changed = result?.version === 1
    && result.old_email
    && isEmail(expectedNewEmail)
    && String(result.old_email).toLowerCase() === oldEmail.toLowerCase()
    && String(result.new_email).toLowerCase() === expectedNewEmail.toLowerCase();
  if (!changed) {
    if (options.fromStoredResult && job.emailChangeRemotePending && job.emailRenamedFrom) {
      await publishRenamedEmail(job, job.emailRenamedFrom);
      if (!job.emailChangeRemotePending) {
        job.emailChangeError = null;
        job.prompt = "远程母账号邮箱已更新。分组、代理、额度和调度保持不变。";
        if (job.resultSaved) job.status = "completed";
      }
      touch(job);
      await saveJobMetadata(job);
      return;
    } else {
      job.prompt = resumeAuthorization
        ? "本次换绑未完成，原登录检查点仍可继续"
        : job.sessionOnly ? "本次换绑未完成，请核对原因后重试" : "原授权文件仍可使用，本次换绑未完成";
      job.emailChangeError ||= signal
        ? "换绑进程被终止"
        : code === 0
          ? "换绑结果未确认"
          : `换绑未完成：${emailChangeStatusText(job.emailChangeErrorStatus || "exception")}`;
      job.status = resumeAuthorization ? "resume_available" : (job.resultSaved || job.sessionReady ? "completed" : "failed");
      job.lastError = resumeAuthorization ? "点击继续流程可恢复 Codex 授权" : null;
    }
    if (job.emailChangeFromPool && job.pendingNewEmail) {
      if (/占用/.test(job.emailChangeError || "")) await emailPool.block(job.pendingNewEmail, job.id);
      else await emailPool.release(job.pendingNewEmail, job.id);
    }
    clearEmailChangeAttempt(job);
    touch(job);
    await saveJobMetadata(job);
    return;
  }

  const duplicate = findJobByEmail(expectedNewEmail);
  if (duplicate && duplicate.id !== job.id) {
    job.pendingNewEmail = expectedNewEmail;
    job.emailChangeError = `ChatGPT 邮箱已更换为 ${expectedNewEmail}，但本地已有相同邮箱的账号，未覆盖。请先处理重复账号后重试完成换绑。`;
    job.prompt = "换绑已在 ChatGPT 完成，本地账号尚未改名";
    job.status = resumeAuthorization ? "resume_available" : (job.resultSaved || job.sessionReady ? "completed" : "failed");
    await emailPool.consume(expectedNewEmail, job.id, job.email);
    clearEmailChangeAttempt(job, { keepPending: true });
    touch(job);
    await saveJobMetadata(job);
    return;
  }

  const manualOtp = result.manual_otp === true;
  // A verified email-change result supersedes any intermediate fallback/wait error (e.g. saved session reauth_required before fresh login succeeded).
  job.emailChangeError = null;
  job.emailChangeReviewAt = null;
  const previousEmail = job.email;
  const persisted = await moveAccountCredentials(previousEmail, expectedNewEmail, job);
  job.email = expectedNewEmail;
  job.mailApiUrl = manualOtp ? null : (job.pendingNewMailApiUrl || job.mailApiUrl);
  job.mailRequestBody = manualOtp ? "" : job.pendingNewMailRequestBody || "";
  job.mailSeenCandidateKeys.clear();
  job.mailCandidateCounts.clear();
  job.mailStatus = job.mailApiUrl ? "baseline" : "manual";
  job.mailApiError = null;
  job.emailRenamedFrom = previousEmail;
  await refreshChangedSession(job);
  job.loginCheckpointAvailable = false;
  await removePrivateFile(job.checkpointPath);
  if (!persisted) {
    job.emailChangeError = "ChatGPT 邮箱已更换，但新邮箱的登录凭据未能写入系统凭据存储。旧邮箱名下的凭据仍保留，请在重启前导出账号原始信息。";
  }
  const published = await publishRenamedEmail(job, previousEmail);
  if (!job.emailChangeError) {
    const mailboxResult = job.mailApiUrl ? "新邮箱取码地址已更新。" : "未配置新邮箱取码地址，旧取码地址已清除。";
    job.prompt = job.emailChangeRemotePending
      ? "ChatGPT 和本地邮箱已更换，远程母账号邮箱尚未更新"
      : published?.updated
        ? `邮箱已换绑。本地和远程母账号邮箱已更新。${mailboxResult}分组、代理、额度和调度未改。现有授权文件仍是旧邮箱，重新授权后会写入新邮箱。`
        : `邮箱已换绑。本地账号邮箱已更新。${mailboxResult}`;
  }
  const shouldAutoReloginAfterEmailChange = !options.fromStoredResult
    && !resumeAuthorization
    && !job.emailChangeError
    && (job.nurture || (job.sessionOnly && job.sessionReady))
    && Boolean(job.password || job.hasPasswordCredential || job.mailApiUrl);
  job.status = resumeAuthorization ? "resume_available" : (shouldAutoReloginAfterEmailChange ? "queued" : "completed");
  job.lastError = resumeAuthorization ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权" : null;
  appendJobLog(job, "[email-change] 邮箱换绑已完成，敏感字段未写入日志。\n");
  await emailPool.consume(expectedNewEmail, job.id, previousEmail);
  clearEmailChangeAttempt(job);
  touch(job);
  await saveJobMetadata(job);
  await removePrivateFile(job.emailChangeResultPath);
  if (shouldAutoReloginAfterEmailChange) {
    job.attempt += 1;
    job.lastError = null;
    job.emailChangeError = null;
    job.parserTail = "";
    recordJobOperation(job, "session_only");
    appendJobLog(job, "[email-change] 换绑已完成，正在使用新邮箱自动重新登录获取最新 Session。\n");
    enqueueJob(job, "session_only", "邮箱已换绑，正在使用新邮箱自动登录");
  }
}

async function refreshChangedSession(job) {
  if (!job.sessionOnly) return;
  job.sessionReady = false;
  try {
    const saved = JSON.parse(await fs.readFile(job.sessionPath, "utf8"));
    if (saved.version === 1 && saved.email?.toLowerCase() === job.email.toLowerCase() && Array.isArray(saved.cookies)) {
      job.sessionReady = true;
      return;
    }
  } catch {}
  await removePrivateFile(job.sessionPath);
  job.emailChangeError = "邮箱已换绑，但新邮箱的 Session 尚未保存。请在更多操作中点击“重新获取 Session”，不要重复换绑。";
}

async function publishRenamedEmail(job, oldEmail) {
  try {
    const published = await publishEmailChange(job, oldEmail);
    if (published?.updated) {
      job.emailChangeRemotePending = false;
      if (!job.emailChangeError) job.emailChangeError = null;
      appendJobLog(job, `[email-change] 已更新远程母账号 #${published.accountID} 的邮箱，分组、代理、额度和调度保持不变。\n`);
      return published;
    }
    job.emailChangeRemotePending = false;
    return published;
  } catch (error) {
    job.emailChangeRemotePending = true;
    job.emailChangeError = `ChatGPT 邮箱已更换。远程母账号邮箱未更新：${error.message} 请在当前账号重试更新远程邮箱，不要再次发起换绑。`;
    job.prompt = "ChatGPT 和本地邮箱已更换，远程母账号邮箱尚未更新";
    appendJobLog(job, "[email-change] 远程母账号邮箱未更新，本地换绑结果已保留。\n");
    return null;
  }
}

async function moveAccountCredentials(oldEmail, newEmail, job) {
  const stored = await loadStoredLoginCredentials(oldEmail);
  const next = {
    password: job.password || stored.password || "",
    totpSecret: job.totpSecret || stored.totpSecret || "",
    proxyUrl: job.proxyUrl || stored.proxyUrl || "",
  };
  const persisted = await saveStoredLoginCredentials(newEmail, next);
  if (!persisted) return false;
  if (oldEmail.toLowerCase() !== newEmail.toLowerCase()) await deleteStoredLoginCredentials(oldEmail);
  return true;
}

function clearEmailChangeAttempt(job, options = {}) {
  job.runMode = null;
  job.runId = null;
  job.emailChangeResumesAuthorization = false;
  job.emailChangeFromPool = false;
  job.emailChangeSourceMailApiUrl = null;
  job.emailChangeSourceMailRequestBody = "";
  if (!options.keepPending) {
    job.pendingNewEmail = null;
    job.pendingNewMailApiUrl = null;
    job.pendingNewMailRequestBody = "";
  }
}

function restoreEmailChangeFailure(job, message) {
  const resumeAuthorization = Boolean(!job.sessionOnly && job.emailChangeResumesAuthorization);
  job.status = resumeAuthorization ? "resume_available" : (job.resultSaved || job.sessionReady ? "completed" : "failed");
  job.prompt = resumeAuthorization
    ? "本次换绑未完成，原登录检查点仍可继续"
    : job.sessionOnly ? "本次换绑未完成，请核对原因后重试" : "原授权文件仍可使用，本次换绑未完成";
  job.emailChangeError = message;
  job.lastError = resumeAuthorization ? "点击继续流程可恢复 Codex 授权" : null;
  if (job.emailChangeFromPool && job.pendingNewEmail) void emailPool.release(job.pendingNewEmail, job.id);
  job.child?.kill("SIGTERM");
  job.child = null;
  clearEmailChangeAttempt(job);
  touch(job);
  void removePrivateFile(job.emailChangeResultPath).catch(() => {});
  void saveJobMetadata(job).catch(() => {});
}

async function recoverCompletedEmailChange(job) {
  if (!job.emailChangeResultPath || job.runMode === "change_email" || job.queuedMode === "change_email") return;
  let result = null;
  try {
    result = JSON.parse(await fs.readFile(job.emailChangeResultPath, "utf8"));
  } catch {
    return;
  }
  if (result?.version !== 1 || !isEmail(result.new_email) || !isEmail(result.old_email)) return;
  if (job.email.toLowerCase() === String(result.new_email).toLowerCase()) {
    await refreshChangedSession(job);
    await saveJobMetadata(job);
    await removePrivateFile(job.emailChangeResultPath);
    return;
  }
  if (job.email.toLowerCase() !== String(result.old_email).toLowerCase()) return;
  job.pendingNewEmail = result.new_email;
  job.pendingNewMailApiUrl = result.manual_otp === true ? null : (job.pendingNewMailApiUrl || job.mailApiUrl);
  appendJobLog(job, "[restore] 检测到已完成的邮箱换绑结果，正在更新本地账号邮箱。\n");
  await finishEmailChange(job, 0, null, { fromStoredResult: true });
}

async function loadTotpSetupResult(job) {
  const data = JSON.parse(await fs.readFile(job.totpResultPath, "utf8"));
  if (data?.version !== 1) throw new Error("2FA 设置结果文件格式不正确");
  if (data.already_enabled) {
    job.totpKnownEnabled = true;
    job.totpSetupSecret = null;
    job.totpSetupUri = null;
    return data;
  }
  const secret = normalizeTotpSecret(data.secret);
  const uri = String(data.otpauth_uri || "");
  if (!uri.startsWith("otpauth://totp/")) throw new Error("2FA 设置地址格式不正确");
  job.totpSetupSecret = secret;
  job.totpSetupUri = uri;
  if (data.activation_mode === "automatic") {
    if (job.status !== "totp_setup_otp") setStage(job, "working", "2FA 密钥已生成，正在自动激活");
  } else {
    setStage(job, "totp_setup_otp", "密钥已生成，请添加到验证器后输入当前 6 位验证码");
  }
  return data;
}

async function finishTotpSetup(job, code, signal) {
  const resumeAuthorization = Boolean(job.totpSetupResumesAuthorization);
  const wasRotate = Boolean(job.totpRotate);
  job.totpRotate = false;
  let result = null;
  try {
    result = await loadTotpSetupResult(job);
  } catch (error) {
    if (error?.code !== "ENOENT" && !job.totpSetupError) job.totpSetupError = error.message;
  }

  const activationSucceeded = result?.activation_succeeded === true;
  let removeResult = false;
  if (code === 0 && result?.already_enabled) {
    job.totpKnownEnabled = true;
    job.prompt = "账号已经启用 2FA，但服务端不会返回原始密钥";
    job.totpSetupError = "如需自动登录，请重新导入这个账号原有的 2FA 密钥";
    removeResult = true;
  } else if ((code === 0 || activationSucceeded) && result?.secret) {
    const secret = normalizeTotpSecret(result.secret);
    job.totpSecret = secret;
    job.hasTotpCredential = true;
    job.totpKnownEnabled = true;
    const persisted = await saveStoredLoginCredentials(job.email, job);
    job.prompt = activationSucceeded && code !== 0
      ? (wasRotate ? "新 2FA 已激活并保存，但最终状态确认未完成" : "2FA 已激活并保存，但最终状态确认未完成")
      : resumeAuthorization
        ? "2FA 已设置并安全保存，可以继续未完成的 Codex 授权"
        : wasRotate
          ? "2FA 密钥已在线更换并安全保存"
          : "2FA 已设置并安全保存，可以继续下载或重新授权";
    job.totpSetupError = !persisted
      ? "当前系统不支持持久凭据存储，2FA 密钥已保留在私有结果文件中，请不要删除该任务目录"
      : activationSucceeded && code !== 0
      ? "激活接口已返回成功，但后续确认请求失败；密钥已保留"
      : null;
    appendJobLog(job, persisted
      ? "[2fa] 2FA 设置成功，密钥已写入系统凭据存储，未写入协议日志。\n"
      : "[2fa] 2FA 设置成功，但当前系统不支持持久凭据存储；密钥已保留在私有结果文件中。\n");
    removeResult = persisted;
  } else {
    job.prompt = resumeAuthorization
      ? "本次 2FA 设置未完成，原登录检查点仍可继续"
      : "授权文件仍然可用，本次 2FA 设置未完成";
    job.totpSetupError ||= signal
      ? `2FA 设置进程被 ${signal} 终止`
      : `2FA 设置进程退出，代码 ${code ?? "未知"}`;
  }

  job.status = resumeAuthorization ? "resume_available" : "completed";
  job.lastError = resumeAuthorization
    ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权"
    : null;
  job.runMode = null;
  job.runId = null;
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupResumesAuthorization = false;
  if (removeResult || !result?.secret || result?.activation_succeeded === false) {
    await removePrivateFile(job.totpResultPath);
  }
  touch(job);
  await saveJobMetadata(job);
}

async function removePrivateFile(filePath) {
  if (!filePath) return;
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function restoreTotpSetupFailure(job, message) {
  const resumeAuthorization = Boolean(job.totpSetupResumesAuthorization);
  job.status = resumeAuthorization ? "resume_available" : "completed";
  job.prompt = resumeAuthorization
    ? "本次 2FA 设置未完成，原登录检查点仍可继续"
    : "授权文件仍然可用，本次 2FA 设置未完成";
  job.totpSetupError = message;
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupResumesAuthorization = false;
  job.lastError = resumeAuthorization ? "点击继续流程可恢复 Codex 授权" : null;
  job.runMode = null;
  job.child?.kill("SIGTERM");
  job.child = null;
  void removePrivateFile(job.totpResultPath).catch(() => {});
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

async function fallbackFromRefresh(job) {
  if (job.runMode !== "refresh" || job.fallbackInProgress) return;
  job.fallbackInProgress = true;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.status = "starting";
  job.prompt = "已有授权状态已过期，正在重新进行邮箱登录";
  job.lastError = null;
  job.mailApiError = null;
  job.smsError = null;
  job.totpSetupError = null;
  job.passwordAddError = null;
  if (!job.emailChangeRemotePending && !job.pendingNewEmail) job.emailChangeError = null;
  job.proxyRegionOverride = null;
  job.parserTail = "";
  job.currentPhone = null;
  job.phoneError = null;
  beginAuthorizationAutomationAttempt(job, "refresh_fallback");
  appendJobLog(job, "[refresh] 刷新令牌已失效，自动回退到邮箱验证码登录。\n");
  job.fallbackInProgress = false;
  if (job.status !== "canceled") {
    enqueueJob(job, "full", "刷新令牌已失效，正在重新登录并授权");
  }
  touch(job);
}

function consumeOutput(job, rawText) {
  const proxyAttemptScan = `${job.proxyAttemptParserTail || ""}${rawText}`;
  job.proxyAttemptParserTail = proxyAttemptScan.slice(-160);
  let proxyAttemptNotices = "";
  for (const match of proxyAttemptScan.matchAll(/\[proxy-session-attempt\]\s+([a-f0-9-]{36})/gi)) {
    const attemptId = match[1].toLowerCase();
    if (job.proxySessionAttemptIds.has(attemptId)) continue;
    job.proxySessionAttemptIds.add(attemptId);
    job.proxyRiskRetryCount = Math.min(MAX_PROXY_RISK_RETRIES, (job.proxyRiskRetryCount || 0) + 1);
    job.proxyConnectionFailureCount = 0;
    proxyAttemptNotices += `[proxy] 正在检测第 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 个新代理会话。\n`;
    void saveJobMetadata(job).catch(() => {});
  }
  const text = `${proxyAttemptNotices}${sanitizeLog(rawText)}`
    .replace(/^\[proxy-session-attempt\][^\r\n]*(?:\r?\n)?/gim, "");
  job.logs = `${job.logs}${text}`.slice(-MAX_LOG_CHARS);
  const scan = `${job.parserTail}${text}`;
  job.parserTail = scan.slice(-2_000);

  const emailChangeOtp = /\[email-change-otp\] state=(waiting|rejected) New email OTP \(6 digits, q=quit\): /.exec(scan);
  if (job.runMode === "change_email" && !job.pendingNewMailApiUrl && emailChangeOtp) {
    job.parserTail = "";
    job.emailChangeError = emailChangeOtp[1] === "rejected"
      ? `${job.pendingNewEmail}：验证码未通过，请核对后重新输入；若已过期，请取消后重新发起换绑。`
      : null;
    setStage(job, "change_email_otp", "已向新邮箱发码，请填写收到的 6 位换绑验证码");
    return;
  }

  if (job.runMode === "change_email") {
    const reuseIdx = scan.lastIndexOf("[1/3] Reusing saved ChatGPT web session");
    const fallbackIdx = Math.max(
      scan.lastIndexOf("[email-change] Saved web session could not be reused"),
      scan.lastIndexOf("[email-change] Web session expired; signing in once more"),
    );
    const freshLoginIdx = scan.lastIndexOf("[1/3] Web password login before changing the account email");
    const eligibilityIdx = scan.lastIndexOf("[email-change] eligibility");
    const waitingOtpIdx = scan.lastIndexOf("[email-change] waiting-otp");
    const latestEcIdx = Math.max(reuseIdx, fallbackIdx, freshLoginIdx, eligibilityIdx, waitingOtpIdx);
    if (latestEcIdx >= 0) {
      if (latestEcIdx === waitingOtpIdx) {
        setStage(job, "working", "已向新邮箱发送验证码，正在自动收码");
      } else if (latestEcIdx === eligibilityIdx) {
        setStage(job, "working", "正在校验换绑资格并提交申请");
      } else if (latestEcIdx === freshLoginIdx) {
        job.emailChangeError = null;
        setStage(job, "working", "旧会话需重新鉴权，正在使用密码和 2FA 自动重登");
      } else if (latestEcIdx === fallbackIdx) {
        job.emailChangeError = null;
        setStage(job, "working", "旧会话需重新鉴权，正在自动重登并继续换绑");
      } else if (latestEcIdx === reuseIdx) {
        setStage(job, "working", "正在校验当前会话");
      }
    }
  }
  const clearingSessionsIdx = scan.lastIndexOf("[session] Clearing other active devices");
  const clearedSessionsIdx = scan.lastIndexOf("[ok] Logged out all other ChatGPT devices");
  const cleanReloginIdx = scan.lastIndexOf("[1/5] Start clean ChatGPT web re-login");
  if (clearedSessionsIdx >= 0) job.otherSessionsCleared = true;
  if (clearingSessionsIdx > Math.max(clearedSessionsIdx, cleanReloginIdx)) {
    setStage(job, "working", "正在清空其他设备会话");
  } else if (clearedSessionsIdx > cleanReloginIdx) {
    const waitingTotp = scan.lastIndexOf("for next 30s 2FA window") > clearedSessionsIdx;
    setStage(job, "working", waitingTotp ? "已踢掉其他设备，等待下一 2FA 周期重登" : "已清空其他设备，正在重新建立干净会话");
  }
  if (scan.includes("[3/5] Password login page reached.")) {
    markAuthorizationRequirement(job, "password");
    if (job.password) markAuthorizationAutomatic(job, "password");
  }
  if (scan.includes("[3/5] Email OTP page reached.")) {
    markAuthorizationRequirement(job, "emailOtp");
  }
  const mailRequestMarkers = [...scan.matchAll(/\[email-otp-requested-at\]\s+(\S+)/g)];
  const latestMailRequestAt = Date.parse(mailRequestMarkers.at(-1)?.[1] || "");
  if (Number.isFinite(latestMailRequestAt)) job.mailOtpRequestedAt = latestMailRequestAt;

  const proxyExitMarkers = [...scan.matchAll(/\[proxy-exit\]\s+(\{[^\r\n]+\})/g)];
  if (proxyExitMarkers.length > 0) {
    let proxyUpdated = false;
    for (const match of proxyExitMarkers) {
      try {
        const parsed = JSON.parse(match[1]);
        const nextIp = normalizeProxyIp(parsed?.ip);
        const nextCountry = normalizeProxyCountry(parsed?.country);
        if (!job.proxyProtected) {
          job.proxyProtected = true;
          proxyUpdated = true;
        }
        if (nextIp && job.proxyIp !== nextIp) {
          job.proxyIp = nextIp;
          proxyUpdated = true;
        }
        if (nextCountry && job.proxyCountry !== nextCountry) {
          job.proxyCountry = nextCountry;
          proxyUpdated = true;
        }
      } catch {
        // Ignore malformed proxy-exit log lines.
      }
    }
    if (proxyUpdated) touch(job);
  }
  if (scan.includes("[checkpoint] Saved verified email login state.")
    || scan.includes("[checkpoint] Updated verified login state after adding the password.")
    || scan.includes("[checkpoint] Updated verified login state after setting 2FA.")
    || scan.includes("[checkpoint] Updated verified login state after changing the email.")) {
    job.loginCheckpointAvailable = true;
  }

  if (scan.includes("[proxy-risk-retry]")) {
    void restartAfterProxyRisk(job, {
      connectionFailure: scan.includes("PROXY_CONNECTION_RETRY"),
    }).catch((error) => {
      finishProxyRiskRetries(job, `自动更换代理会话失败：${error.message}`);
    });
    return;
  }

  if (job.runMode === "refresh" && scan.includes("REFRESH_TOKEN_INVALID")) {
    void fallbackFromRefresh(job);
    return;
  }

  if (job.runMode === "totp_setup" && scan.includes("[2fa-setup-ready]") && !job.totpResultLoading && !job.totpSetupSecret) {
    job.totpResultLoading = true;
    setStage(job, "working", "2FA 密钥已经生成，正在安全读取");
    void loadTotpSetupResult(job)
      .catch((error) => {
        job.totpSetupError = `无法读取 2FA 密钥：${error.message}`;
        job.child?.kill("SIGTERM");
        touch(job);
      })
      .finally(() => {
        job.totpResultLoading = false;
      });
  }

  if (job.runMode === "totp_setup" && scan.includes("[2fa-already-enabled]")) {
    job.totpKnownEnabled = true;
    setStage(job, "working", "账号已经启用 2FA，正在收尾");
  }

  if (job.runMode === "totp_setup" && scan.includes("[ok] 2FA setup activated")) {
    setStage(job, "working", "2FA 已激活，正在安全保存密钥");
  }

  if (scan.includes("[security-check-required]")) {
    if (job.runMode === "totp_setup") {
      job.totpSetupError = "本次登录需要浏览器安全校验，2FA 尚未设置";
      touch(job);
      return;
    }
    if (job.runMode === "password_add") {
      job.passwordAddError = "添加密码需要浏览器安全校验，请稍后重试或更换代理 IP";
      touch(job);
      return;
    }
    if (job.runMode === "change_email") {
      job.emailChangeError = "换绑邮箱需要浏览器安全校验，请稍后重试或更换代理 IP";
      touch(job);
      return;
    }
    requireBrowserSecurityCheck(job);
    return;
  }

  if (scan.includes("[profile-security-check-required]")) {
    if (job.runMode === "totp_setup") {
      job.totpSetupError = "账号资料校验未通过，2FA 尚未设置";
      touch(job);
      return;
    }
    if (job.runMode === "password_add") {
      job.passwordAddError = "账号资料校验未通过，密码尚未添加";
      touch(job);
      return;
    }
    if (job.runMode === "change_email") {
      job.emailChangeError = "账号资料校验未通过，邮箱尚未更换";
      touch(job);
      return;
    }
    requireProfileSecurityCheck(job);
    return;
  }

  if (scan.includes("ACCOUNT_PROFILE_REQUIRED")) {
    failAccountProfileRequired(job);
    return;
  }

  const sessionErrorLines = [...scan.matchAll(/^\[error\]\s*([^\r\n]+)/gim)];
  const latestSessionError = sessionErrorLines.at(-1)?.[1] || "";
  if (/Your sign-in session is no longer valid|["']code["']\s*:\s*["'](?:invalid_state|invalid_auth_step)["']|Invalid authorization step/i.test(latestSessionError)) {
    if (job.runMode === "totp_setup") {
      job.totpSetupError = "设置 2FA 时登录状态失效，请稍后重试";
      touch(job);
      return;
    }
    if (job.runMode === "password_add") {
      job.passwordAddError = "添加密码时登录状态失效，请稍后重试";
      touch(job);
      return;
    }
    if (job.runMode === "change_email") {
      if (job.password || job.hasPasswordCredential) {
        job.emailChangeError = null;
        setStage(job, "working", "旧会话已失效，正在自动重登并继续换绑");
      } else {
        job.emailChangeError = "换绑邮箱时登录状态失效，请稍后重试";
        touch(job);
      }
      return;
    }
    requireReauthorization(job, "当前登录状态已经失效，继续更换手机号也无法发送验证码");
    return;
  }

  if (scan.includes("[auth-expired]")) {
    stopSmsPolling(job);
    releaseSmsNumber(job, "idle");
    job.currentPhone = null;
    job.phoneError = null;
    setStage(job, "starting", "新登录状态被服务端拒绝，正在自动重新获取邮箱验证码");
  }

  const emailOtpPromptIndex = scan.lastIndexOf("Email OTP (r=resend, q=quit):");
  const passwordPromptIndex = scan.lastIndexOf("Password (q=quit):");
  const totpSetupPromptIndex = scan.lastIndexOf("2FA setup OTP (6 digits, q=quit):");
  const mfaReachedIndex = scan.lastIndexOf("[mfa] TOTP 2FA challenge reached.");
  const mfaAcceptedIndex = scan.lastIndexOf("[ok] 2FA verification accepted");
  const mfaPromptIndex = scan.lastIndexOf("2FA OTP (6 digits, q=quit):");
  const phoneNumberPromptIndex = scan.lastIndexOf("Phone number, E.164 format");
  const phoneOtpPromptIndex = scan.lastIndexOf("Phone OTP (r=resend, p=change phone, q=quit):");
  const latestPromptIndex = Math.max(
    emailOtpPromptIndex,
    passwordPromptIndex,
    totpSetupPromptIndex,
    mfaPromptIndex,
    phoneNumberPromptIndex,
    phoneOtpPromptIndex,
  );

  if (emailOtpPromptIndex >= 0 && emailOtpPromptIndex === latestPromptIndex) {
    markAuthorizationRequirement(job, "emailOtp");
    const rejected = scan.includes("[email-otp-rejected]");
    const autoMailbox = Boolean(otpMailboxForJob(job).url);
    job.manualEmailWaiting = !autoMailbox;
    if (!autoMailbox) job.autoRetryPaused = true;
    setStage(
      job,
      "email_otp",
      rejected
        ? "邮箱验证码错误，请重新输入或重新发送"
        : autoMailbox
          ? (job.runMode === "change_email"
            ? "正在自动读取源邮箱的登录验证码"
            : "正在等待收码接口返回新验证码，也可以手动输入")
          : "已暂停，等待人工输入邮箱验证码；已释放并发名额，后续不再自动重试",
    );
    if (autoMailbox) void beginMailPolling(job);
    else {
      void saveJobMetadata(job).catch((error) => {
        job.lastError = `${job.email}：保存人工等待状态失败，请重试保存或检查数据目录：${error.message}`;
        touch(job);
      });
      scheduleQueuedJobs();
    }
  }
  if (passwordPromptIndex >= 0 && passwordPromptIndex === latestPromptIndex) {
    markAuthorizationRequirement(job, "password");
    stopMailPolling(job);
    setStage(job, "password", "请输入账号密码");
  }
  if (totpSetupPromptIndex >= 0 && totpSetupPromptIndex === latestPromptIndex) {
    setStage(job, "totp_setup_otp", "请将密钥添加到验证器后输入当前 6 位验证码");
  }
  if (mfaReachedIndex > Math.max(latestPromptIndex, mfaAcceptedIndex)) {
    markAuthorizationRequirement(job, "mfa");
    setStage(job, "working", job.totpSecret ? "正在自动完成 2FA 验证" : "正在准备 2FA 验证");
  } else if (mfaPromptIndex >= 0 && mfaPromptIndex === latestPromptIndex && mfaPromptIndex > mfaReachedIndex) {
    markAuthorizationRequirement(job, "mfa");
    setStage(job, "mfa_otp", "请输入 6 位 2FA 验证码");
  }
  if (scan.includes("[mfa] Generated a 6-digit code from the configured 2FA key.")) {
    markAuthorizationAutomatic(job, "mfa");
  }
  if (phoneNumberPromptIndex >= 0 && phoneNumberPromptIndex === latestPromptIndex) {
    stopMailPolling(job);
    const hasRestoredSession = Boolean(job.smsClient?.retainsSession && job.smsClient.hasTicket?.());
    setStage(
      job,
      "phone",
      hasRestoredSession
        ? "正在使用原 CDK 会话自动更换新手机号"
        : GPTPLUSCH_SMS_AUTO
          ? "请输入短效接码 CDK，自动取号并绑定"
          : SMS688_AUTO
            ? "正在通过 SMS688 自动获取并填写手机号"
            : "请输入需要绑定的手机号",
    );
    if (job.smsReplacing) {
      // replaceSmsCdk is actively driving the transition back to phone stage.
    } else if (GPTPLUSCH_SMS_AUTO && hasRestoredSession && !job.smsSwitchToken && !["requesting", "waiting_stock", "switching", "switch_cooldown"].includes(job.smsStatus)) {
      void switchSmsNumber(job);
    } else if (GPTPLUSCH_SMS_AUTO && job.smsStatus === "idle") {
      void acquirePoolNumber(job);
    }
  } else if (phoneOtpPromptIndex >= 0 && phoneOtpPromptIndex === latestPromptIndex) {
    if (job.smsStatus !== "error") job.phoneError = null;
    setStage(
      job,
      "phone_otp",
      job.currentPhone ? `短信验证码已发送至 ${job.currentPhone}` : "请输入手机短信验证码",
    );
    if (job.smsOrderId && job.smsNumber === job.currentPhone) void beginSmsPolling(job);
  }

  const sendFailures = [...scan.matchAll(/\[warn\] Could not send SMS to (\+\d+):\s*([^\r\n]+)/g)];
  if (sendFailures.length) {
    const latest = sendFailures.at(-1);
    const retained = job.smsClient?.retainsSession && job.smsNumber === latest[1];
    const autoReplacing = job.smsReplacing || (GPTPLUSCH_SMS_AUTO && !job.smsClient && ["pool_checking", "requesting"].includes(job.smsStatus));
    job.currentPhone = latest[1];
    job.phoneError = friendlyPhoneError(latest[2]);
    if (!retained && !autoReplacing && job.smsOrderId && job.smsNumber === job.currentPhone) {
      releaseSmsNumber(job, "error", SMS_AUTO ? `${SMS_AUTO_NAME} 号码未通过验证，请先核对账号和平台接码状态后再重试` : "该平台手机号无法接收验证码，请重新取号或手动输入其他手机号");
    }
    if (!autoReplacing) {
      setStage(job, "phone", retained ? "正在自动更换新手机号" : `手机号 ${job.currentPhone} 无法接收验证码，请更换手机号`);
    }
    if (retained && !job.smsSwitchToken && !job.smsReplacing && job.smsSwitchFrom !== latest[1]) {
      job.smsSwitchFrom = latest[1];
      void switchSmsNumber(job);
    }
  }

  const validationFailures = [...scan.matchAll(/\[warn\] Phone OTP validation failed:\s*([^\r\n]+)/g)];
  if (validationFailures.length) {
    const validationMessage = validationFailures.at(-1)[1];
    job.phoneError = friendlyPhoneOtpError(validationMessage);
    stopSmsPolling(job);
    if (job.smsClient?.retainsSession && job.smsOrderId) {
      setStage(job, "phone_otp", "验证码未通过，正在保留原 CDK 会话并自动换号");
      if (!job.smsSwitchToken) void switchSmsNumber(job, { ignoreReceived: true });
      touch(job);
      return;
    }
    if (job.smsStatus === "submitted") {
      job.smsStatus = "error";
      job.smsError = SMS_AUTO ? `${SMS_AUTO_NAME} 验证码未通过验证，请核对账号状态后取消并重新授权` : "平台返回的验证码未通过验证，请重新发送或更换手机号";
    }
    setStage(
      job,
      "phone_otp",
      SMS_AUTO ? `${SMS_AUTO_NAME} 自动验证已暂停，请查看当前账号的错误提示` : (job.currentPhone ? `请重新输入发送至 ${job.currentPhone} 的验证码` : "请重新输入手机验证码"),
    );
    if (!SMS_AUTO && shouldChangePhoneAfterOtpFailure(validationMessage)) {
      job.smsError = job.phoneError;
      appendJobLog(job, "[sms] 当前手机号已被服务端拒绝，停止提交旧验证码并自动返回换号步骤。\n");
      void submitJobInput(job, { action: "change_phone", value: "" }, {
        preservePhoneError: true,
      }).catch((error) => {
        failJob(job, `无法自动返回换号步骤：${error.message}`);
      });
      touch(job);
      return;
    }
  }
  if (scan.includes("[ok] Phone OTP validated")) {
    completeSmsNumber(job);
  }
  if (scan.includes("[5/5] Select workspace") || scan.includes("[6/6] Convert OAuth callback")) {
    setStage(job, "finalizing", "正在完成授权并生成文件");
  }
  if (scan.includes("[4/5] Existing workspace/session selected")) {
    setStage(job, "finalizing", "账号已绑定手机号，正在继续授权");
  }
  if (scan.includes("[ok] Saved sub2api import:")) {
    job.resultSaved = true;
    setStage(job, "finalizing", "导入文件已生成，正在收尾");
  }
  if (scan.includes("[ok] Saved web session:")) {
    job.sessionReady = true;
    setStage(job, "finalizing", "网页登录完成，正在保存 Session");
  }
  if (scan.includes("[ok] Account password added and saved securely")) {
    setStage(job, "finalizing", "密码已添加，正在安全保存新密码");
  }
  if (job.runMode === "change_email" && scan.includes("[email-change] eligibility")) {
    setStage(job, "working", "正在检查是否可以换绑邮箱");
  }
  if (job.runMode === "change_email" && scan.includes("[email-change] waiting-otp")) {
    setStage(job, "working", "已向新邮箱发送验证码，正在等待取码结果");
  }
  const emailChangeFailures = [...scan.matchAll(/\[email-change-failed\] status=([a-z0-9_]+)/g)];
  if (job.runMode === "change_email" && emailChangeFailures.length) {
    const status = emailChangeFailures.at(-1)[1];
    job.emailChangeErrorStatus = status;
    if (status === "begin_forbidden") job.emailChangeReviewAt ??= Date.now() + 25 * 60 * 60 * 1000;
    if (status === "reauth_required") {
      // Saved web session expired; protocol-login will automatically fall back to fresh login.
      setStage(job, "working", "旧会话已失效，正在自动重新登录并继续换绑");
    } else {
      job.emailChangeError = emailChangeStatusText(status);
      setStage(job, "working", job.emailChangeError);
    }
  }
  if (job.runMode === "change_email" && scan.includes("[email-change-changed]")) {
    job.emailChangeError = null;
    job.emailChangeReviewAt = null;
    setStage(job, "finalizing", "邮箱已更换，正在更新本地账号");
  }
  const errorMatches = [...scan.matchAll(/\[error\]\s*([^\r\n]+)/g)];
  if (errorMatches.length) {
    const errorMessage = extractResponseMessage(errorMatches.at(-1)[1]);
    if (job.runMode === "totp_setup") {
      job.totpSetupError = errorMessage;
    } else if (job.runMode === "password_add") {
      job.passwordAddError = errorMessage;
    } else if (job.runMode === "change_email") {
      job.emailChangeError = job.emailChangeError || errorMessage;
    } else {
      failJob(job, errorMessage);
    }
  }
  if (SMS688_AUTO && job.status === "phone" && job.smsStatus === "idle" && !job.phoneError) {
    void acquireSmsNumber(job, "sms688", { apiKey: SMS688_API_KEY }).catch(() => {});
  }
  touch(job);
}

async function restartAfterProxyRisk(job, options = {}) {
  if (job.proxyRiskRestarting || isTerminalStatus(job.status)) return;
  if (job.autoRetryPaused) {
    finishProxyRiskRetries(job, "该账号已转人工处理，已停止自动重试；请处理验证后手动重新授权");
    return;
  }
  job.proxyRiskRestarting = true;
  const mode = job.runMode || job.queuedMode || "full";
  try {
    const activeProxyUrl = job.proxyUrl || job.activeProxyUrl || "";
    if (!activeProxyUrl) {
      if (job.directTlsFallbackAttempted) {
        finishProxyRiskRetries(job, "Cloudflare 安全校验未能完成，直连 TLS 指纹筛选已经使用过，请稍后重试");
        return;
      }
      job.directTlsFallbackAttempted = true;
      const fallbackProfile = await directTlsProfileProbe.resolve();
      appendJobLog(job, `[tls] Cloudflare 求解未完成，正在启用直连 TLS 指纹筛选兜底（${fallbackProfile}）。\n`);
    } else if (!proxySupportsSessionRotation(activeProxyUrl)) {
      finishProxyRiskRetries(
        job,
        "当前代理没有可识别的会话编号，无法自动轮换；请更换代理配置后重试",
      );
      return;
    }
    if ((job.proxyRiskRetryCount || 0) >= MAX_PROXY_RISK_RETRIES) {
      finishProxyRiskRetries(job, `代理会话已自动更换 ${MAX_PROXY_RISK_RETRIES} 次，仍然触发安全校验`);
      return;
    }
    if (options.connectionFailure) {
      job.proxyConnectionFailureCount = (job.proxyConnectionFailureCount || 0) + 1;
      if (job.proxyConnectionFailureCount >= MAX_PROXY_CONNECTION_FAILURES) {
        finishProxyRiskRetries(
          job,
          `代理连接连续失败 ${MAX_PROXY_CONNECTION_FAILURES} 次，已停止自动重试`,
        );
        return;
      }
    }

    if (!job.proxyUrl && autoProxy.isEnabled()) {
      const totalFailures = (job.proxyRiskRetryCount || 0) + (job.proxyConnectionFailureCount || 0);
      if (totalFailures >= 2 && totalFailures % 2 === 0) {
        const currentRegion = job.proxyRegionOverride || autoProxy.getRegion() || "JP";
        const nextRegion = fallback711Region(currentRegion);
        if (nextRegion) {
          job.proxyRegionOverride = nextRegion === autoProxy.getRegion() ? null : nextRegion;
          appendJobLog(
            job,
            `[proxy] 当前地区 ${currentRegion} 连续触发风控或连接异常，本次自动切换至备用地区 ${nextRegion} 重试。\n`,
          );
        }
      }
    }

    stopMailPolling(job);
    stopSmsPolling(job);
    releaseSmsNumber(job, "idle");
    job.queueRunId = null;
    job.runId = crypto.randomUUID();
    const restartRunId = job.runId;
    job.child?.kill("SIGTERM");
    job.child = null;
    if (mode === "full") await removePrivateFile(job.checkpointPath);
    job.parserTail = "";
    job.lastError = null;
    job.currentPhone = null;
    job.phoneError = null;
    job.securityCheckRequired = false;
    job.restartRequired = false;
    appendJobLog(
      job,
      options.connectionFailure
        ? `[proxy] 代理连接失败，HTTP 检测次数仍为 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES}；连接失败 ${job.proxyConnectionFailureCount}/${MAX_PROXY_CONNECTION_FAILURES}。\n`
        : `[proxy] 登录阶段触发安全校验，已使用 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 个代理会话，正在继续更换。\n`,
    );
    if (options.connectionFailure) {
      const retryDelay = Math.min(
        PROXY_CONNECTION_RETRY_MAX_MS,
        PROXY_CONNECTION_RETRY_BASE_MS * (2 ** Math.min(job.proxyConnectionFailureCount - 1, 4)),
      );
      job.status = "starting";
      job.prompt = `代理连接失败，${Math.ceil(retryDelay / 1_000)} 秒后更换会话`;
      touch(job);
      await saveJobMetadata(job);
      await delay(retryDelay);
      if (job.runId !== restartRunId || isTerminalStatus(job.status)) return;
    }
    job.proxyRiskRestarting = false;
    enqueueJob(
      job,
      mode,
      options.connectionFailure
        ? `代理连接失败，正在更换会话；HTTP 检测次数仍为 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES}`
        : `代理触发安全校验，已使用 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 个代理会话`,
    );
  } finally {
    job.proxyRiskRestarting = false;
  }
}

function finishProxyRiskRetries(job, message) {
  job.proxyRiskRestarting = false;
  if (job.runMode === "totp_setup" || job.queuedMode === "totp_setup") {
    restoreTotpSetupFailure(job, message);
    return;
  }
  if (job.runMode === "password_add" || job.queuedMode === "password_add") {
    restorePasswordAddFailure(job, message);
    scheduleQueuedJobs();
    return;
  }
  if (job.runMode === "change_email" || job.queuedMode === "change_email") {
    restoreEmailChangeFailure(job, message);
    scheduleQueuedJobs();
    return;
  }
  if (job.resultSaved) {
    job.status = "completed";
    job.prompt = "原授权文件仍然可用，自动更换代理未能完成本次操作";
    job.lastError = message;
    job.runMode = null;
    job.child?.kill("SIGTERM");
    job.child = null;
    touch(job);
    void saveJobMetadata(job).catch(() => {});
    scheduleQueuedJobs();
    return;
  }
  failJob(job, message);
  job.child?.kill("SIGTERM");
  job.child = null;
  scheduleQueuedJobs();
}

function requireReauthorization(job, message) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "reauth_required";
  job.prompt = "登录状态已失效，需要重新授权";
  job.lastError = message;
  job.phoneError = null;
  job.restartRequired = true;
  job.child?.kill("SIGTERM");
  touch(job);
}

function requireBrowserSecurityCheck(job) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "手机号绑定需要浏览器安全校验";
  job.lastError = "邮箱登录已经成功，但服务端拒绝了本次纯协议短信请求；可以手动重试，若仍被拒绝则需要稍后再试";
  job.phoneError = null;
  job.securityCheckRequired = true;
  job.child?.kill("SIGTERM");
  touch(job);
}

function requireProfileSecurityCheck(job) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "账号资料创建需要安全校验";
  job.lastError = "邮箱验证码已经通过，但账号资料创建仍被 Sentinel 安全校验拒绝；可以点击重新授权再次生成动态校验令牌";
  job.phoneError = null;
  job.securityCheckRequired = true;
  job.child?.kill("SIGTERM");
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

function failAccountProfileRequired(job) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "账号注册资料未完成";
  job.lastError = "邮箱验证已经成功，但该邮箱还没有完成账号资料填写。请先在官方页面完成姓名和出生日期后再重新授权。";
  job.phoneError = null;
  job.child?.kill("SIGTERM");
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

function markResumeAvailable(job, reason = "登录流程中断") {
  stopMailPolling(job);
  stopSmsPolling(job);
  job.status = "resume_available";
  job.prompt = "邮箱登录检查点仍然有效，可以继续手机号绑定";
  job.lastError = `${reason}，继续时会优先恢复已保存状态；状态失效才重新获取邮箱验证码`;
  job.child = null;
  job.currentPhone = null;
  job.loginCheckpointAvailable = true;
  touch(job);
}

function friendlyPhoneError(message) {
  const text = String(message || "");
  if (/suspicious behavior/i.test(text)) return "该手机号触发了风控，请更换手机号或稍后重试";
  if (/too many|rate.?limit|HTTP 429/i.test(text)) return "短信发送过于频繁，请稍后重试或更换手机号";
  if (/already|used|unsupported|invalid phone/i.test(text)) return "该手机号不可用或已被使用，请更换手机号";
  return "短信验证码发送失败，请更换手机号后重试";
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

function friendlyPhoneOtpError(message) {
  const text = String(message || "");
  if (/phone_recently_used|phone number was recently used/i.test(text)) {
    return "该手机号近期已被使用，已停止重复提交，请更换手机号";
  }
  if (/phone_number_in_use|phone number already in use/i.test(text)) {
    return "该手机号已绑定其他账号，请更换手机号";
  }
  if (/expired/i.test(text)) return "手机验证码已过期，请重新发送或更换手机号";
  if (/too many|rate.?limit|HTTP 429/i.test(text)) {
    return "验证次数过多，已停止自动提交，请稍后更换手机号";
  }
  return "手机验证码不正确，请重新输入；也可以重新发送或更换手机号";
}

function shouldChangePhoneAfterOtpFailure(message) {
  return /phone_recently_used|phone number was recently used|phone_number_in_use|phone number already in use|too many|rate.?limit|HTTP 429/i
    .test(String(message || ""));
}

function acquireCustomSmsEntry(entries) {
  const poolKey = crypto.createHash("sha256")
    .update(JSON.stringify(entries))
    .digest("base64url");
  const nextIndex = customSmsPoolPositions.get(poolKey) || 0;
  if (nextIndex >= entries.length) return null;
  customSmsPoolPositions.set(poolKey, nextIndex + 1);
  return entries[nextIndex];
}

async function acquirePoolNumber(job, manualCdk = null) {
  if (!GPTPLUSCH_SMS_AUTO || job.smsClient || job.status !== "phone" || !job.child || !["idle", "pool_empty", "error"].includes(job.smsStatus)) return;
  const token = crypto.randomUUID();
  job.smsPoolToken = token;
  job.smsStatus = "pool_checking";
  job.smsError = null;
  touch(job);
  let card;
  try {
    card = await smsPool.claim(job.id, job.email);
    if (job.smsPoolToken !== token || job.status !== "phone" || !job.child) {
      if (card) await smsPool.settle(card.id, job.id, "review");
      return;
    }
    if (!card && !manualCdk) {
      job.smsStatus = "pool_empty";
      job.prompt = "CDK 池暂无可用卡，请输入 CDK 或向卡池导入";
      return;
    }
    await acquireSmsNumber(job, "gptplusch", { cdk: card?.cdk || manualCdk, poolId: card?.id });
  } catch (error) {
    if (card && !job.smsClient?.retainsSession) await smsPool.settle(card.id, job.id, "review").catch(() => {});
    if (job.smsPoolToken === token && job.status === "phone") {
      job.smsStatus = "error";
      job.smsError = safeSmsProviderError(error);
    }
  } finally { if (job.smsPoolToken === token) job.smsPoolToken = null; touch(job); }
}

function settleSmsPool(job, status, manualCdk = "") {
  const id = job.smsPoolId;
  job.smsPoolId = null;
  if (id) {
    void smsPool.settle(id, job.id, status).catch(() => {
      job.smsError = "CDK 池状态保存失败，该卡仍保留占用，请管理员核对卡池后重试";
      touch(job);
    });
    return;
  }
  if (status === "scrapped" && manualCdk) {
    void smsPool.markScrapped(manualCdk, job.id, job.email).catch(() => {
      job.smsError = "报废 CDK 写入卡池失败，请管理员核对卡池后重试";
      touch(job);
    });
  }
}

function smsSessionPath(job) {
  return job?.outputPath ? path.join(path.dirname(job.outputPath), SMS_SESSION_FILENAME) : "";
}

async function restoreGptpluschSmsSession(job) {
  const sessionFile = smsSessionPath(job);
  if (!sessionFile) return;
  if (job.resultSaved) {
    await deleteGptpluschSession(sessionFile);
    return;
  }
  if (!GPTPLUSCH_SMS_AUTO || job.smsClient) return;
  const restored = await loadGptpluschSession(sessionFile, OUTPUT_ROOT);
  if (!restored?.ticket) return;
  let smsClient;
  smsClient = createSmsProvider("gptplusch", {}, {
    gptpluschSmsApiBase: process.env.GPTPLUSCH_SMS_API_BASE,
    directSwitchCooldownMs: GPTPLUSCH_CS_SWITCH_COOLDOWN_MS,
    restoredGptpluschSession: restored,
    onGptpluschSessionChange: (snapshot) => saveGptpluschSession(sessionFile, OUTPUT_ROOT, snapshot),
    onGptpluschSessionClear: () => deleteGptpluschSession(sessionFile),
    onReceived: () => {
      if (job.smsClient === smsClient) settleSmsPool(job, "used");
    },
    onSmsStateChange: ({ attempt, remainingSwitches }) => {
      if (job.smsClient !== smsClient) return;
      const nextAttempt = Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : null;
      const nextRemaining = Number.isSafeInteger(remainingSwitches) && remainingSwitches >= 0 ? remainingSwitches : null;
      if (job.smsAttempt !== nextAttempt || job.smsRemainingSwitches !== nextRemaining) {
        job.smsAttempt = nextAttempt;
        job.smsRemainingSwitches = nextRemaining;
        touch(job);
      }
    },
    onRetry: ({ nextRetryAt, reason }) => {
      if (job.smsClient !== smsClient || !job.child) return;
      job.smsNextRetryAt = nextRetryAt;
      job.smsError = null;
      job.smsStatus = nextRetryAt
        ? (reason === "stock" ? "waiting_stock" : reason === "switch_cooldown" ? "switch_cooldown" : "retrying")
        : job.smsSwitchToken ? "switching" : job.smsOrderId ? "waiting_sms" : "requesting";
      touch(job);
    },
    onStockWait: (nextRetryAt) => {
      if (job.smsClient !== smsClient || job.status !== "phone" || !job.child) return;
      job.smsStatus = nextRetryAt ? "waiting_stock" : "requesting";
      job.smsNextRetryAt = nextRetryAt;
      job.smsError = null;
      touch(job);
    },
  });
  job.smsClient = smsClient;
  job.smsProviderId = smsClient.id;
  job.smsProviderName = smsClient.name;
  job.smsServiceLabel = smsClient.serviceLabel;
  job.smsOrderId = smsClient.getOrderId?.() || null;
  job.smsNumber = restored.number || null;
  job.smsAttempt = Number.isSafeInteger(restored.attempt) && restored.attempt >= 1 ? restored.attempt : null;
  job.smsRemainingSwitches = Number.isSafeInteger(restored.remainingSwitches) && restored.remainingSwitches >= 0 ? restored.remainingSwitches : null;
  job.smsLastSubmittedCode = null;
  job.smsStatus = restored.number ? "number_acquired" : "switching";
  job.smsError = null;
  if (["resume_available", "failed"].includes(job.status)) {
    job.prompt = "服务重启后已恢复原 CDK 会话；点击重试将复用原会话继续取号验证";
  }
  appendJobLog(job, "[sms] 服务重启后已从本地加密会话恢复原 CDK 会话，继续授权时将直接复用。\n");
}

async function replaceSmsCdk(job, cdk = null, options = {}) {
  if (job.smsReplacing || !job.child || !["phone", "phone_otp"].includes(job.status)) return;
  job.smsReplacing = true;
  const runId = job.runId;
  const wasOtp = job.status === "phone_otp";
  const settleStatus = options.settleStatus || "review";
  job.smsSwitchToken = null;
  job.smsSwitchFrom = null;
  job.smsPoolToken = null;
  releaseSmsNumber(job, "requesting", null, { settleStatus });
  job.smsError = null;
  job.phoneError = null;
  if (options.prompt) job.prompt = options.prompt;
  appendJobLog(job, options.logMessage || `[sms] 正在更换${cdk ? "新 CDK" : " CDK 池新卡"}并继续手机号验证。\n`);
  touch(job);
  try {
    if (wasOtp) {
      await submitJobInput(job, { action: "change_phone" }, { source: "sms-provider", preserveSms: true });
      const deadline = Date.now() + 10_000;
      while (job.runId === runId && job.child && !shuttingDown && job.status === "working" && Date.now() < deadline) {
        await delay(50);
      }
      if (job.runId !== runId || !job.child || shuttingDown) return;
      if (job.status !== "phone") throw new Error("授权会话未返回手机号步骤，请稍后重试或取消任务");
    }
    job.smsStatus = "idle";
    job.smsReplacing = false;
    await acquirePoolNumber(job, cdk);
  } catch (error) {
    job.smsReplacing = false;
    if (job.runId === runId && job.child && ["phone", "phone_otp"].includes(job.status)) {
      job.smsStatus = "error";
      job.smsError = safeSmsProviderError(error);
      touch(job);
    }
  } finally {
    job.smsReplacing = false;
  }
}

async function switchSmsNumber(job, options = {}) {
  if (!job.smsClient || !job.smsOrderId || job.smsSwitchToken || job.smsReplacing || !["phone", "phone_otp"].includes(job.status)) return;
  const switchCount = typeof job.smsClient.getSwitchCount === "function" ? job.smsClient.getSwitchCount() : 0;
  const limitedSwitchCdk = typeof job.smsClient.isOpenaiCdk === "function" && job.smsClient.isOpenaiCdk();
  if (GPTPLUSCH_SMS_AUTO && job.smsClient.retainsSession && limitedSwitchCdk && switchCount >= MAX_SMS_SWITCHES_PER_CDK) {
    await replaceSmsCdk(job, null, {
      settleStatus: "scrapped",
      prompt: "当前 CDK 已报废，正在更换新 CDK 继续",
      logMessage: `[sms] 当前 CDK 已换号 ${switchCount} 次（${switchCount + 1} 次取号均失败），已标记报废，正在自动更换新 CDK 继续。\n`,
    });
    return;
  }
  const client = job.smsClient;
  const token = crypto.randomUUID();
  const orderId = job.smsOrderId;
  job.smsSwitchToken = token;
  job.smsStatus = "switching";
  job.smsCanSwitch = false;
  job.smsRecoverSwitch = false;
  job.smsError = null;
  stopSmsPolling(job);
  touch(job);
  const current = () => job.smsSwitchToken === token && job.smsClient === client && job.child && !shuttingDown;
  try {
    const order = await client.switchNumber(orderId, options);
    if (!current() || !["phone", "phone_otp"].includes(job.status)) return;
    if (order.received) {
      if (job.status !== "phone_otp") {
        job.smsStatus = "error";
        job.smsError = "原卡已收到短信，发送失败的号码不再自动替换，请核对原接码记录";
        return;
      }
      job.smsStatus = "number_acquired";
      void beginSmsPolling(job);
      return;
    }
    if (job.status === "phone_otp") await submitJobInput(job, { action: "change_phone" }, { source: "sms-provider", preserveSms: true });
    const deadline = Date.now() + 10_000;
    while (current() && job.status === "working" && Date.now() < deadline) await delay(50);
    if (!current()) return;
    if (job.status !== "phone") throw new Error("授权会话未返回手机号步骤，请取消后重新授权");
    job.smsNumber = order.number;
    job.smsSwitchFrom = null;
    job.smsLastSubmittedCode = null;
    job.smsStatus = "number_acquired";
    job.smsNextRetryAt = null;
    job.smsError = null;
    await saveJobMetadata(job);
    if (!current() || job.status !== "phone") return;
    await submitJobInput(job, { action: "phone", value: order.number }, { source: "sms-provider" });
  } catch (error) {
    if (!current()) return;
    if (GPTPLUSCH_SMS_AUTO && client.retainsSession && client.isDirectCdk?.() && error?.code === "SMS_SWITCH_UNAVAILABLE") {
      if (job.smsSwitchToken === token) job.smsSwitchToken = null;
      await replaceSmsCdk(job, null, {
        settleStatus: "scrapped",
        prompt: "当前 CS 卡换号次数已用尽，已标记报废，正在更换新 CDK 继续",
        logMessage: "[sms] 当前 CS 卡换号次数已用尽，已标记报废并写入卡池，正在自动更换新 CDK 继续。\n",
      });
      return;
    }
    job.smsStatus = "error";
    job.smsCanSwitch = error.canSwitch === true;
    job.smsRecoverSwitch = error.recoverSwitch === true;
    job.smsError = safeSmsProviderError(error);
  } finally { if (job.smsSwitchToken === token) job.smsSwitchToken = null; touch(job); }
}

async function acquireSmsNumber(job, providerId, config) {
  requireStage(job, "phone");
  if (["requesting", "waiting_stock", "switching", "switch_cooldown"].includes(job.smsStatus)) throw httpError(409, "正在获取手机号，请不要重复提交");

  let smsClient;
  try {
    smsClient = createSmsProvider(providerId, config, {
      lubanApiBase: process.env.LUBAN_SMS_API_BASE,
      smsBowerApiBase: process.env.SMSBOWER_API_BASE,
      acquireCustomSmsEntry,
      sms688ApiBase: process.env.SMS688_API_BASE,
      gptpluschSmsApiBase: process.env.GPTPLUSCH_SMS_API_BASE,
      directSwitchCooldownMs: GPTPLUSCH_CS_SWITCH_COOLDOWN_MS,
      claimGptpluschCdk: (cdk) => claimGptpluschCdk(path.join(OUTPUT_ROOT, "sms-cards"), cdk),
      onGptpluschSessionChange: smsSessionPath(job)
        ? (snapshot) => saveGptpluschSession(smsSessionPath(job), OUTPUT_ROOT, snapshot)
        : undefined,
      onGptpluschSessionClear: smsSessionPath(job)
        ? () => deleteGptpluschSession(smsSessionPath(job))
        : undefined,
      onReceived: () => {
        if (job.smsClient === smsClient) settleSmsPool(job, "used");
      },
      onSmsStateChange: ({ attempt, remainingSwitches }) => {
        if (job.smsClient !== smsClient) return;
        const nextAttempt = Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : null;
        const nextRemaining = Number.isSafeInteger(remainingSwitches) && remainingSwitches >= 0 ? remainingSwitches : null;
        if (job.smsAttempt !== nextAttempt || job.smsRemainingSwitches !== nextRemaining) {
          job.smsAttempt = nextAttempt;
          job.smsRemainingSwitches = nextRemaining;
          touch(job);
        }
      },
      onRetry: ({ nextRetryAt, reason }) => {
        if (job.smsClient !== smsClient || !job.child) return;
        job.smsNextRetryAt = nextRetryAt;
        job.smsError = null;
        job.smsStatus = nextRetryAt
          ? (reason === "stock" ? "waiting_stock" : reason === "switch_cooldown" ? "switch_cooldown" : "retrying")
          : job.smsSwitchToken ? "switching" : job.smsOrderId ? "waiting_sms" : "requesting";
        touch(job);
      },
      onStockWait: (nextRetryAt) => {
        if (job.smsClient !== smsClient || job.status !== "phone" || !job.child) return;
        job.smsStatus = nextRetryAt ? "waiting_stock" : "requesting";
        job.smsNextRetryAt = nextRetryAt;
        job.smsError = null;
        touch(job);
      },
    });
  } catch (error) {
    if (["sms688", "gptplusch"].includes(providerId)) {
      job.smsProviderId = providerId;
      job.smsProviderName = providerId === "gptplusch" ? "自动接码" : "SMS688";
      job.smsStatus = "error";
      job.smsError = providerId === "gptplusch"
        ? "接码配置无效，请管理员检查接口地址后重试"
        : "请管理员配置服务端 SMS688 API Key 后重启服务，再重试取号";
      touch(job);
    }
    throw httpError(400, safeSmsProviderError(error, config?.apiKey));
  }

  releaseSmsNumber(job, "idle");
  job.smsClient = smsClient;
  job.smsPoolId = config?.poolId || null;
  job.smsProviderId = smsClient.id;
  job.smsProviderName = smsClient.name;
  job.smsServiceLabel = smsClient.serviceLabel;
  job.smsStatus = "requesting";
  job.smsError = null;
  touch(job);

  let order;
  try {
    order = await smsClient.getNumber();
    if (job.status !== "phone" || !job.child || job.smsClient !== smsClient) {
      void smsClient.release(order.requestId).catch(() => {});
      throw httpError(409, "任务已经不在手机号输入步骤，平台号码已释放");
    }
    job.smsOrderId = order.requestId;
    job.smsNumber = order.number;
    job.smsStatus = "number_acquired";
    job.smsError = null;
    await saveJobMetadata(job);
    if (job.status !== "phone" || !job.child || job.smsClient !== smsClient) return;
    appendJobLog(job, `[sms] 已从 ${smsClient.name} 获取手机号并提交，等待短信发送结果。\n`);
    await submitJobInput(job, { action: "phone", value: order.number }, { source: "sms-provider" });
  } catch (error) {
    const currentClient = job.smsClient === smsClient;
    if (GPTPLUSCH_SMS_AUTO && smsClient.retainsSession && currentClient && smsClient.isDirectCdk?.()
      && ["SMS_SWITCH_UNAVAILABLE", "SMS_NO_NUMBER_SCRAPPED"].includes(error?.code)) {
      await replaceSmsCdk(job, null, {
        settleStatus: "scrapped",
        prompt: "当前 CS 卡未取到号码或换号次数已用尽，已标记报废，正在更换新 CDK 继续",
        logMessage: `[sms] 当前 CS 卡未取到可用号码（${safeSmsProviderError(error)}），已标记报废并写入卡池，正在自动更换新 CDK 继续。\n`,
      });
      return;
    }
    if (smsClient.retainsSession && currentClient) {
      job.smsStatus = "error";
      job.smsError = `${safeSmsProviderError(error)}；原 CDK 会话已保留，未自动释放或领取新卡`;
      job.smsNextRetryAt = null;
      touch(job);
      return;
    }
    if (order?.requestId && job.smsOrderId === order.requestId) releaseSmsNumber(job, "error");
    if (["sms688", "gptplusch"].includes(smsClient.id) && /释放|本地接码已停止/.test(error?.message || "")) {
      job.smsError = safeSmsProviderError(error, smsClient.apiKey);
      touch(job);
    }
    if (job.status === "phone" && currentClient) {
      job.smsStatus = "error";
      job.smsError = safeSmsProviderError(error, smsClient.apiKey);
      if (!order) job.smsClient = null;
      job.smsNextRetryAt = null;
      settleSmsPool(job, "review");
      touch(job);
    }
    if (error?.status) throw error;
    throw httpError(502, safeSmsProviderError(error, smsClient.apiKey));
  }
}

async function beginSmsPolling(job) {
  if (
    !job.smsClient
    || !job.smsOrderId
    || job.smsPollToken
    || job.status !== "phone_otp"
    || !["number_acquired", "waiting_sms"].includes(job.smsStatus)
  ) return;
  const pollToken = crypto.randomUUID();
  const requestId = job.smsOrderId;
  const smsClient = job.smsClient;
  const startedAt = Date.now();
  job.smsPollToken = pollToken;
  job.smsStatus = "waiting_sms";
  job.smsError = null;
  touch(job);

  try {
    if (smsClient.markReady) {
      await smsClient.markReady(requestId).catch((error) => {
        appendJobLog(job, `[sms] ${smsClient.name} 更新号码就绪状态失败：${safeSmsProviderError(error)}\n`);
      });
    }
    while (
      job.smsPollToken === pollToken &&
      job.smsOrderId === requestId &&
      job.status === "phone_otp" &&
      job.child &&
      Date.now() - startedAt < Math.min(SMS_POLL_TIMEOUT_MS, smsClient.pollTimeoutMs || SMS_POLL_TIMEOUT_MS)
    ) {
      let retryAfterMs = Math.max(SMS_POLL_INTERVAL_MS, smsClient.pollIntervalMs || 0);
      try {
        const result = await smsClient.getSms(requestId);
        if (job.smsPollToken !== pollToken || job.status !== "phone_otp" || !job.child) return;
        if (result.status === "received") {
          if (job.smsLastSubmittedCode === result.code) {
            job.smsStatus = "error";
            job.smsError = "接码平台仍返回已提交过的验证码，已停止重复提交";
            appendJobLog(job, `[sms] ${smsClient.name} 返回了已提交过的验证码，已停止本次自动轮询。\n`);
            touch(job);
            return;
          }
          job.smsLastSubmittedCode = result.code;
          job.smsStatus = "submitting";
          job.smsError = null;
          appendJobLog(job, `[sms] 已从 ${smsClient.name} 获取短信验证码并自动提交。\n`);
          await submitJobInput(job, { action: "phone_otp", value: result.code }, { source: "sms-provider" });
          return;
        }
        job.smsStatus = "waiting_sms";
        job.smsCanSwitch = result.canSwitch === true;
        job.smsError = null;
      } catch (error) {
        if (job.smsPollToken !== pollToken) return;
        if (error?.terminal) {
          if (smsClient.retainsSession && error.canSwitch) {
            void switchSmsNumber(job);
            return;
          }
          if (GPTPLUSCH_SMS_AUTO && smsClient.retainsSession && smsClient.isDirectCdk?.() && error.code === "SMS_SWITCH_UNAVAILABLE") {
            void replaceSmsCdk(job, null, {
              settleStatus: "scrapped",
              prompt: "当前 CS 卡换号次数已用尽，已标记报废，正在更换新 CDK 继续",
              logMessage: "[sms] 当前 CS 卡换号次数已用尽且未收到验证码，已标记报废并写入卡池，正在自动更换新 CDK 继续。\n",
            });
            return;
          }
          job.smsStatus = "error";
          job.smsCanSwitch = error.canSwitch === true;
          job.smsError = error.canSwitch ? safeSmsProviderError(error) : `${safeSmsProviderError(error)}，${SMS_AUTO ? `请在 ${SMS_AUTO_NAME} 核对接码状态后取消并重新授权` : "可以手动输入验证码或更换手机号"}`;
          touch(job);
          return;
        }
        job.smsStatus = "waiting_sms";
        retryAfterMs = Math.max(retryAfterMs, error?.retryAfterMs || 0);
        job.smsError = `${safeSmsProviderError(error)}，正在自动重试`;
        touch(job);
      }
      const remainingMs = Math.min(SMS_POLL_TIMEOUT_MS, smsClient.pollTimeoutMs || SMS_POLL_TIMEOUT_MS) - (Date.now() - startedAt);
      await delay(Math.max(0, Math.min(retryAfterMs, remainingMs)));
    }

    if (job.smsPollToken === pollToken && job.status === "phone_otp") {
      if (smsClient.retainsSession) {
        void switchSmsNumber(job);
        return;
      }
      job.smsStatus = "error";
      job.smsError = job.smsCanSwitch ? "等待短信超时，可使用原 CDK 换号继续" : SMS_AUTO ? `等待 ${SMS_AUTO_NAME} 短信超时，请在平台核对接码状态后取消并重新授权` : "等待平台短信超时，可以手动输入验证码或更换手机号";
      touch(job);
    }
  } finally {
    if (job.smsPollToken === pollToken) {
      job.smsPollToken = null;
      touch(job);
    }
  }
}

function stopSmsPolling(job) {
  job.smsPollToken = null;
}

function releaseSmsNumber(job, nextStatus = "idle", errorMessage = null, options = {}) {
  const settleStatus = options.settleStatus || "review";
  const manualCdk = settleStatus === "scrapped" && !job.smsPoolId ? job.smsClient?.getCdk?.() : "";
  settleSmsPool(job, settleStatus, manualCdk);
  job.smsPoolToken = null;
  job.smsSwitchToken = null;
  job.smsSwitchFrom = null;
  job.smsCanSwitch = false;
  job.smsRecoverSwitch = false;
  job.smsNextRetryAt = null;
  const requestId = job.smsOrderId;
  const smsClient = job.smsClient;
  const providerName = job.smsProviderName || smsClient?.name || "接码平台";
  smsClient?.cancel?.();
  stopSmsPolling(job);
  job.smsOrderId = null;
  job.smsNumber = null;
  job.smsAttempt = null;
  job.smsRemainingSwitches = null;
  job.smsClient = null;
  job.smsLastSubmittedCode = null;
  job.smsStatus = nextStatus;
  job.smsError = errorMessage;
  if (nextStatus === "idle") {
    job.smsProviderId = null;
    job.smsProviderName = null;
    job.smsServiceLabel = null;
  }
  if (requestId && smsClient) {
    void smsClient.release(requestId).catch((error) => {
      if (nextStatus !== "requesting" && !job.smsClient && ["sms688", "gptplusch"].includes(smsClient.id)) {
        job.smsError = smsClient.id === "gptplusch" ? safeSmsProviderError(error) : "SMS688 号码释放未确认，请在平台检查该账号使用的租约";
        touch(job);
      }
      appendJobLog(job, `[sms] ${providerName} 号码释放请求失败，请在平台控制台检查订单。\n`);
    });
  }
  if (job.outputPath) {
    void deleteGptpluschSession(smsSessionPath(job));
    void saveJobMetadata(job).catch(() => {});
  }
}

function completeSmsNumber(job) {
  const requestId = job.smsOrderId;
  const smsClient = job.smsClient;
  if (!requestId || !smsClient) return;
  settleSmsPool(job, "used");
  job.smsCanSwitch = false;
  job.smsRecoverSwitch = false;
  stopSmsPolling(job);
  job.smsOrderId = null;
  job.smsClient = null;
  job.smsLastSubmittedCode = null;
  job.smsStatus = "completed";
  job.smsError = null;
  if (job.outputPath) void deleteGptpluschSession(smsSessionPath(job));
  appendJobLog(job, `[sms] 手机验证码已通过，正在完成 ${smsClient.name} 订单。\n`);
  if (smsClient.complete) {
    void smsClient.complete(requestId).catch((error) => {
      if (smsClient.id === "sms688") {
        job.smsError = "手机验证已通过，但 SMS688 租约收尾未确认，请在平台检查";
      }
      appendJobLog(job, `[sms] ${smsClient.name} 完成订单失败：${safeSmsProviderError(error)}\n`);
      touch(job);
    });
  }
  touch(job);
  if (job.outputPath) void saveJobMetadata(job).catch(() => {});
}

function newSmsState() {
  return {
    smsProviderId: null,
    smsProviderName: null,
    smsServiceLabel: null,
    smsOrderId: null,
    smsNumber: null,
    smsAttempt: null,
    smsRemainingSwitches: null,
    smsClient: null,
    smsStatus: "idle",
    smsError: null,
    smsPollToken: null,
    smsLastSubmittedCode: null,
    smsPoolId: null,
    smsPoolToken: null,
    smsSwitchToken: null,
    smsSwitchFrom: null,
    smsCanSwitch: false,
    smsRecoverSwitch: false,
    smsNextRetryAt: null,
    smsReplacing: false,
  };
}

function restoredSmsState(metadata = {}) {
  const orderId = metadata.sms_order_id || metadata.luban_request_id;
  const number = metadata.sms_number || metadata.luban_number;
  if (!orderId || !number) return newSmsState();
  return {
    ...newSmsState(),
    smsProviderId: metadata.sms_provider_id || "luban",
    smsProviderName: metadata.sms_provider_name || (metadata.sms_provider_id === "smsbower" ? "SMSBower" : "LubanSMS"),
    smsServiceLabel: metadata.sms_service_label || metadata.luban_service_id || null,
    smsOrderId: String(orderId),
    smsNumber: String(number),
    smsClient: null,
    smsStatus: "error",
    smsError: SMS_AUTO ? `服务重启后已停止 ${metadata.sms_provider_name || SMS_AUTO_NAME} 自动验证，请在平台核对原接码状态后重新授权` : "服务重启后已停止自动收短信，可手动输入验证码或换号",
    smsPollToken: null,
    smsLastSubmittedCode: null,
  };
}

function safeSmsProviderError(error, apiKey = "") {
  let message = String(error?.message || "接码平台请求失败");
  if (apiKey) message = message.replaceAll(apiKey, "<已隐藏密钥>");
  return message
    .replace(/apikey=[^&\s]+/gi, "apikey=<已隐藏>")
    .replace(/api_key=[^&\s]+/gi, "api_key=<已隐藏>")
    .replace(/https?:\/\/\S+/gi, "<已隐藏接口地址>")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 220);
}

async function submitJobInput(job, body, options = {}) {
  if (!job.child || !isActive(job.status)) {
    throw httpError(409, "This login flow is not waiting for input");
  }
  const action = String(body.action || "");
  if (SMS_AUTO && ["phone", "phone_otp", "resend_phone", "change_phone"].includes(action) && options.source !== "sms-provider") {
    throw httpError(409, `手机号和短信验证码由 ${SMS_AUTO_NAME} 自动提交，请在当前账号查看处理状态`);
  }
  const rawValue = String(body.value || "");
  const value = rawValue.trim();
  let inputValue = "";

  if (action === "password") {
    requireStage(job, "password");
    if (!rawValue) throw httpError(400, "密码不能为空");
    await saveStoredLoginCredentials(job.email, {
      password: rawValue,
      totpSecret: job.totpSecret,
      proxyUrl: job.proxyUrl,
    });
    job.loginMode = "password";
    job.password = rawValue;
    job.hasPasswordCredential = true;
    markAuthorizationManual(job, "password");
    await saveJobMetadata(job);
    inputValue = rawValue;
    setStage(job, "working", "正在验证账号密码");
  } else if (action === "mfa_otp") {
    requireStage(job, "mfa_otp");
    if (!/^\d{6}$/.test(value)) throw httpError(400, "2FA 验证码必须是 6 位数字");
    inputValue = value;
    markAuthorizationManual(job, "mfa");
    setStage(job, "working", "正在验证 2FA 验证码");
  } else if (action === "totp_setup_otp") {
    requireStage(job, "totp_setup_otp");
    if (!/^\d{6}$/.test(value)) throw httpError(400, "设置 2FA 的验证码必须是 6 位数字");
    inputValue = value;
    setStage(job, "working", "正在激活新的 2FA");
  } else if (action === "email_otp") {
    requireStage(job, "email_otp");
    if (!/^\d{6}$/.test(value)) throw httpError(400, "Email code must be 6 digits");
    requireManualEmailSlot(job);
    stopMailPolling(job);
    job.parserTail = "";
    markAuthorizationManual(job, "emailOtp");
    inputValue = value;
    setStage(job, "working", "正在验证邮箱验证码");
  } else if (action === "change_email_otp") {
    if (shuttingDown || job.status !== "change_email_otp" || job.runMode !== "change_email"
      || job.pendingNewMailApiUrl || !job.child.stdin.writable || job.child.stdin.destroyed
      || job.child.exitCode !== null || job.child.signalCode !== null) {
      throw httpError(409, "当前未等待换绑验证码，请刷新后查看该账号的换绑状态");
    }
    if (typeof body.value !== "string" || !/^\d{6}$/.test(value)) throw httpError(400, "换绑验证码必须是 6 位数字，请重新输入");
    inputValue = value;
    job.emailChangeError = null;
    setStage(job, "working", "正在验证新邮箱的换绑验证码");
  } else if (action === "resend_email") {
    requireStage(job, "email_otp");
    requireManualEmailSlot(job);
    stopMailPolling(job);
    job.parserTail = "";
    inputValue = "r";
    setStage(job, "working", "正在重新发送邮箱验证码");
  } else if (action === "phone") {
    requireStage(job, "phone");
    if (!/^\+[1-9]\d{6,14}$/.test(value)) throw httpError(400, "Phone number must use E.164 format, for example +60123456789");
    if (options.source !== "sms-provider") releaseSmsNumber(job, "idle");
    job.currentPhone = value;
    job.phoneError = null;
    inputValue = value;
    setStage(job, "working", `正在向 ${value} 发送手机验证码`);
  } else if (action === "phone_otp") {
    requireStage(job, "phone_otp");
    if (!/^\d{4,8}$/.test(value)) throw httpError(400, "Phone code must be 4 to 8 digits");
    stopSmsPolling(job);
    if (job.smsOrderId) job.smsStatus = options.source === "sms-provider" ? "submitted" : "manual_submitted";
    job.phoneError = null;
    inputValue = value;
    setStage(job, "working", "正在验证手机验证码");
  } else if (action === "resend_phone") {
    requireStage(job, "phone_otp");
    stopSmsPolling(job);
    if (job.smsOrderId) job.smsStatus = "number_acquired";
    job.phoneError = null;
    inputValue = "r";
    setStage(job, "working", job.currentPhone ? `正在向 ${job.currentPhone} 重新发送验证码` : "正在重新发送手机验证码");
  } else if (action === "change_phone") {
    requireStage(job, "phone_otp");
    const preservedPhoneError = options.preservePhoneError ? job.phoneError : null;
    if (!options.preserveSms) releaseSmsNumber(
      job,
      options.preservePhoneError ? "error" : "idle",
      options.preservePhoneError ? preservedPhoneError : null,
    );
    job.currentPhone = null;
    job.phoneError = preservedPhoneError;
    inputValue = "p";
    setStage(
      job,
      "working",
      options.preservePhoneError ? "当前手机号不可用，正在返回换号步骤" : "正在返回手机号输入",
    );
  } else {
    throw httpError(400, "Unsupported input action");
  }

  job.parserTail = "";
  job.child.stdin.write(`${inputValue}\n`);
  touch(job);
  if (action === "email_otp" || action === "resend_email") await saveJobMetadata(job);
}

async function cancelJob(job) {
  if (!isActive(job.status)) return;
  if (job.runMode === "totp_setup" || job.queuedMode === "totp_setup") {
    stopMailPolling(job);
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    await finishTotpSetup(job, 1, "SIGTERM");
    if (!job.totpKnownEnabled) {
      job.prompt = job.resultSaved
        ? "授权文件仍然可用，2FA 设置已取消"
        : "2FA 设置已取消，原登录检查点仍可继续";
      job.totpSetupError = null;
      touch(job);
      await saveJobMetadata(job);
    }
    scheduleQueuedJobs();
    return;
  }
  if (job.runMode === "password_add" || job.queuedMode === "password_add") {
    stopMailPolling(job);
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    await finishPasswordAdd(job, 1, "SIGTERM");
    if (job.passwordAddError) {
      job.prompt = "原授权文件仍可使用，添加密码已取消";
      job.passwordAddError = null;
      touch(job);
      await saveJobMetadata(job);
    }
    scheduleQueuedJobs();
    return;
  }
  if (job.runMode === "change_email" || job.queuedMode === "change_email") {
    stopMailPolling(job);
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    await finishEmailChange(job, 1, "SIGTERM");
    if (!job.emailRenamedFrom) {
      job.prompt = job.resultSaved ? "原授权文件仍可使用，换绑已取消" : "换绑已取消，原登录检查点仍可继续";
      job.emailChangeError = null;
      touch(job);
      await saveJobMetadata(job);
    }
    scheduleQueuedJobs();
    return;
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "canceled";
  job.prompt = "流程已取消";
  job.child?.kill("SIGTERM");
  job.child = null;
  touch(job);
  void saveJobMetadata(job).catch(() => {});
  scheduleQueuedJobs();
}

async function cancelAllJobs() {
  const activeJobs = [...jobs.values()].filter((job) => isActive(job.status));
  if (!activeJobs.length) return 0;
  queueSchedulingPaused = true;
  try {
    await Promise.all(activeJobs.map((job) => withEmailJobLock(job.email, () => cancelJob(job))));
    await Promise.all(activeJobs.map((job) => saveJobMetadata(job)));
  } finally {
    queueSchedulingPaused = false;
  }
  scheduleQueuedJobs();
  return activeJobs.length;
}

async function downloadResult(res, job) {
  if (!job.resultSaved || !(await fileExists(job.outputPath))) {
    sendJson(res, 409, { error: "The sub2api import file is not ready" });
    return;
  }
  const safeEmail = job.email.replace(/[^a-zA-Z0-9@._+-]/g, "_");
  const data = await fs.readFile(job.outputPath);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-disposition": `attachment; filename="${safeEmail}-sub2api-import-oauth-${downloadTimestamp()}.json"`,
    "content-length": data.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

async function downloadBatchResult(res, ids) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw httpError(400, "请至少选择一个已完成任务");
  }
  const uniqueIds = [...new Set(ids.map((id) => String(id)))];
  if (uniqueIds.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多下载 ${MAX_BATCH_JOBS} 个账号`);

  const selected = uniqueIds.map((id) => jobs.get(id));
  if (selected.some((job) => !job)) throw httpError(404, "部分任务不存在，请刷新页面后重试");
  const downloadable = selected.filter((job) => job.resultSaved);
  if (downloadable.length === 0) throw httpError(409, "选中的任务里没有已完成的导入文件");

  const accounts = [];
  const proxies = [];
  for (const job of downloadable) {
    if (!(await fileExists(job.outputPath))) throw httpError(409, `${job.email} 的导入文件不存在`);
    const data = JSON.parse(await fs.readFile(job.outputPath, "utf8"));
    if (data.type !== "sub2api-data" || !Array.isArray(data.accounts)) {
      throw httpError(409, `${job.email} 的导入文件格式不正确`);
    }
    accounts.push(...data.accounts);
    if (Array.isArray(data.proxies)) proxies.push(...data.proxies);
  }

  const payload = Buffer.from(`${JSON.stringify({
    type: "sub2api-data",
    version: 1,
    exported_at: new Date().toISOString(),
    proxies: uniqueByJson(proxies),
    accounts,
  }, null, 2)}\n`);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-disposition": `attachment; filename="sub2api-import-oauth-${accounts.length}-accounts-${downloadTimestamp()}.json"`,
    "content-length": payload.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

async function buildSub2ApiUploadPayload(downloadable) {
  const accounts = [];
  const proxies = [];
  for (const job of downloadable) {
    if (job.skipPool) throw httpError(409, `${job.email} 已选择不导入到号池，仅保留授权和导出`);
    if (!(await fileExists(job.outputPath))) throw httpError(409, `${job.email} 的导入文件不存在`);
    const data = JSON.parse(await fs.readFile(job.outputPath, "utf8"));
    if (data.type !== "sub2api-data" || !Array.isArray(data.accounts)) {
      throw httpError(409, `${job.email} 的导入文件格式不正确`);
    }
    accounts.push(...data.accounts);
    if (Array.isArray(data.proxies)) proxies.push(...data.proxies);
  }
  return {
    type: "sub2api-data",
    version: 1,
    exported_at: new Date().toISOString(),
    proxies: uniqueByJson(proxies),
    accounts,
  };
}

function normalizeSub2ApiConfig(value) {
  const config = value && typeof value === "object" ? value : {};
  const baseUrl = String(config.baseUrl || "").trim().replace(/\/+$/, "");
  const adminApiKey = String(config.adminApiKey || "").trim();
  if (!baseUrl) throw httpError(400, "请填写 Sub2API 后端地址");
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw httpError(400, "Sub2API 后端地址格式不正确");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw httpError(400, "Sub2API 后端地址必须使用 HTTP 或 HTTPS");
  }
  if (!adminApiKey || adminApiKey.length > 512 || /[\r\n]/.test(adminApiKey)) {
    throw httpError(400, "请填写有效的 Sub2API 管理员 API Key");
  }
  const rawGroupIds = Array.isArray(config.groupIds)
    ? config.groupIds
    : String(config.groupId || "").trim() ? [config.groupId] : [];
  const groupIds = [...new Set(rawGroupIds.map((value) => String(value).trim()).filter(Boolean))].map((value) => {
    if (!/^\d+$/.test(value) || Number(value) <= 0 || Number(value) > Number.MAX_SAFE_INTEGER) {
      throw httpError(400, "目标号池 ID 无效");
    }
    return Number(value);
  });
  const proxyText = String(config.proxyId || "").trim();
  if (proxyText && (!/^\d+$/.test(proxyText) || Number(proxyText) <= 0 || Number(proxyText) > Number.MAX_SAFE_INTEGER)) {
    throw httpError(400, "代理 ID 无效");
  }
  const proxyId = proxyText ? Number(proxyText) : 0;
  const concurrency = parseOptionalSub2ApiInteger(config.concurrency, "并发数", 0, 10000);
  const loadFactor = parseOptionalSub2ApiInteger(config.loadFactor, "负载因子", 0, 10000);
  const priority = parseOptionalSub2ApiInteger(config.priority, "优先级", 0, 10000);
  const modelWhitelist = parseSub2ApiModelWhitelist(config.modelWhitelist);
  const codexFingerprintMode = String(config.codexFingerprintMode || "session").trim().toLowerCase();
  if (!["off", "device", "session", "full"].includes(codexFingerprintMode)) {
    throw httpError(400, "Codex 指纹收敛模式无效");
  }
  return { baseUrl, adminApiKey, groupIds, proxyId, concurrency, loadFactor, priority, modelWhitelist, codexFingerprintMode };
}

function readDurationEnv(name, fallback, minimum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= minimum ? value : fallback;
}

function readIntegerEnv(name, fallback, minimum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= minimum ? value : fallback;
}

function parseOptionalSub2ApiInteger(value, label, min, max) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) throw httpError(400, `${label}必须是数字`);
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw httpError(400, `${label}范围必须是 ${min} 到 ${max}`);
  return parsed;
}

function parseSub2ApiModelWhitelist(value) {
  const models = String(value || "")
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (models.length > 200) throw httpError(400, "支持模型最多填写 200 个");
  if (models.some((model) => model.length > 200 || /[\r\n]/.test(model))) throw httpError(400, "支持模型名称格式不正确");
  return [...new Set(models)];
}

function requestSub2Api(config, endpoint, options = {}) {
  const requestPromise = performSub2ApiRequest(config, endpoint, options);
  sub2ApiRequestPromises.add(requestPromise);
  void requestPromise.then(
    () => sub2ApiRequestPromises.delete(requestPromise),
    () => sub2ApiRequestPromises.delete(requestPromise),
  );
  return requestPromise;
}

async function performSub2ApiRequest(config, endpoint, options = {}) {
  const controller = new AbortController();
  sub2ApiRequestControllers.add(controller);
  const timeout = setTimeout(() => controller.abort(), 120_000);
  try {
    const response = await fetch(`${config.baseUrl}${endpoint}`, {
      ...options,
      redirect: "manual",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-api-key": config.adminApiKey,
        ...(options.headers || {}),
      },
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const message = sub2ApiResponseMessage(payload, text).slice(0, 500);
      const error = httpError(502, `Sub2API 返回 HTTP ${response.status}${message ? `：${message}` : ""}`);
      error.remoteStatus = response.status;
      throw error;
    }
    return payload;
  } catch (error) {
    if (error?.status) throw error;
    if (error?.name === "AbortError") {
      throw httpError(shuttingDown ? 503 : 504, shuttingDown ? "Sub2API 请求已因服务关闭而取消" : "Sub2API 请求超时");
    }
    throw httpError(502, `无法连接 Sub2API 后端：${error.message}`);
  } finally {
    clearTimeout(timeout);
    sub2ApiRequestControllers.delete(controller);
  }
}

function sub2ApiResponseMessage(payload, text) {
  const message = payload?.error?.message || payload?.message || payload?.error || "";
  return typeof message === "string" && message.trim()
    ? message.trim()
    : extractResponseMessage(text);
}

async function loadSub2ApiMonitorConfiguration() {
  try {
    const saved = JSON.parse(await fs.readFile(SUB2API_MONITOR_PATH, "utf8"));
    const config = normalizeSub2ApiConfig(saved.config);
    sub2ApiMonitorConfig = { ...config, enabled: saved.enabled === true };
    sub2ApiMonitorState.lastCheckAt = saved.state?.lastCheckAt || null;
    sub2ApiMonitorState.lastError = saved.state?.lastError || null;
    sub2ApiMonitorState.lastResult = saved.state?.lastResult && typeof saved.state.lastResult === "object"
      ? saved.state.lastResult
      : null;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn(`[warn] Sub2API 号池监控配置无法读取：${String(error?.message || error).slice(0, 180)}`);
    }
    sub2ApiMonitorConfig = null;
  }
}

async function persistSub2ApiMonitorConfiguration() {
  if (!sub2ApiMonitorConfig) {
    await fs.rm(SUB2API_MONITOR_PATH, { force: true });
    return;
  }
  const payload = {
    version: 1,
    enabled: Boolean(sub2ApiMonitorConfig.enabled),
    config: {
      baseUrl: sub2ApiMonitorConfig.baseUrl,
      adminApiKey: sub2ApiMonitorConfig.adminApiKey,
      groupIds: sub2ApiMonitorConfig.groupIds,
      proxyId: sub2ApiMonitorConfig.proxyId,
      concurrency: sub2ApiMonitorConfig.concurrency,
      loadFactor: sub2ApiMonitorConfig.loadFactor,
      priority: sub2ApiMonitorConfig.priority,
      modelWhitelist: sub2ApiMonitorConfig.modelWhitelist,
      codexFingerprintMode: sub2ApiMonitorConfig.codexFingerprintMode,
    },
    state: {
      lastCheckAt: sub2ApiMonitorState.lastCheckAt,
      lastError: sub2ApiMonitorState.lastError,
      lastResult: sub2ApiMonitorState.lastResult,
    },
    updatedAt: new Date().toISOString(),
  };
  const tempPath = `${SUB2API_MONITOR_PATH}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tempPath, SUB2API_MONITOR_PATH);
}

function publicSub2ApiMonitorState() {
  return {
    configured: Boolean(sub2ApiMonitorConfig?.baseUrl && sub2ApiMonitorConfig?.adminApiKey),
    enabled: Boolean(sub2ApiMonitorConfig?.enabled),
    baseUrl: sub2ApiMonitorConfig?.baseUrl || null,
    groupIds: sub2ApiMonitorConfig?.groupIds || [],
    intervalMinutes: Math.max(1, Math.round(SUB2API_MONITOR_INTERVAL_MS / 60_000)),
    cooldownMinutes: Math.max(1, Math.round(SUB2API_AUTO_REPAIR_COOLDOWN_MS / 60_000)),
    running: sub2ApiMonitorState.running,
    lastCheckAt: sub2ApiMonitorState.lastCheckAt,
    nextCheckAt: sub2ApiMonitorState.nextCheckAt,
    lastError: sub2ApiMonitorState.lastError,
    lastResult: sub2ApiMonitorState.lastResult,
  };
}

function scheduleSub2ApiMonitor() {
  if (sub2ApiMonitorTimer) {
    clearInterval(sub2ApiMonitorTimer);
    sub2ApiMonitorTimer = null;
  }
  sub2ApiMonitorState.nextCheckAt = null;
  if (!sub2ApiMonitorConfig?.enabled || shuttingDown) return;
  const interval = Number.isFinite(SUB2API_MONITOR_INTERVAL_MS) && SUB2API_MONITOR_INTERVAL_MS >= 1_000
    ? SUB2API_MONITOR_INTERVAL_MS
    : 5 * 60_000;
  sub2ApiMonitorState.nextCheckAt = new Date(Date.now() + interval).toISOString();
  sub2ApiMonitorTimer = setInterval(() => {
    sub2ApiMonitorState.nextCheckAt = new Date(Date.now() + interval).toISOString();
    void runSub2ApiMonitor("scheduled").catch((error) => {
      console.warn(`[warn] Sub2API 号池巡检失败：${String(error?.message || error).slice(0, 180)}`);
    });
  }, interval);
  sub2ApiMonitorTimer.unref?.();
}

async function runSub2ApiMonitor(trigger = "scheduled") {
  if (!sub2ApiMonitorConfig?.enabled) throw httpError(409, "Sub2API 号池监控未启用");
  if (sub2ApiMonitorPromise) return sub2ApiMonitorPromise;
  const config = { ...sub2ApiMonitorConfig, groupIds: [...sub2ApiMonitorConfig.groupIds] };
  sub2ApiMonitorPromise = (async () => {
    sub2ApiMonitorState.running = true;
    sub2ApiMonitorState.lastError = null;
    const summary = {
      trigger,
      checked: 0,
      matched: 0,
      started: 0,
      updated: 0,
      missingTask: 0,
      ineligible: 0,
      blocked: 0,
      busy: 0,
      cooldown: 0,
      outsideGroups: 0,
      missingEmail: 0,
    };
    try {
      await syncCompletedOutputs(true);
sessionKeepalive.start();
      await retryPendingSub2ApiUploads(config, summary);
      if (shuttingDown) throw httpError(503, "服务正在关闭，已停止号池巡检");
      const remoteAccounts = await listSub2ApiErrorAccounts(config);
      summary.checked = remoteAccounts.length;
      const grouped = new Map();
      for (const account of remoteAccounts) {
        if (!isSub2ApiAccountInMonitoredGroups(account, config.groupIds)) {
          summary.outsideGroups += 1;
          continue;
        }
        const email = sub2ApiAccountEmail(account);
        if (!email) {
          summary.missingEmail += 1;
          continue;
        }
        if (!grouped.has(email)) grouped.set(email, []);
        grouped.get(email).push(account);
      }

      for (const [email, accounts] of grouped) {
        await withEmailJobLock(email, async () => {
          const job = findJobByEmail(email);
          if (!job) {
            summary.missingTask += accounts.length;
            return;
          }
          summary.matched += accounts.length;
          if (job.autoRepairBlocked) {
            summary.blocked += accounts.length;
            return;
          }
          if (isActive(job.status) || job.autoRepairOperation) {
            summary.busy += accounts.length;
            return;
          }
          if (isAutoRepairCoolingDown(job)) {
            summary.cooldown += accounts.length;
            return;
          }
          await reloadMissingJobCredentials(job);
          const eligibility = getAutoRepairEligibility(job);
          if (!eligibility.eligible) {
            summary.ineligible += accounts.length;
            return;
          }

          const operation = createSub2ApiAutoRepairOperation(config, accounts);
          await forceReloginJob(job, {}, { autoRepair: operation });
          appendJobLog(job, `[monitor] Sub2API 号池发现 ${accounts.length} 条异常记录，已自动加入重新登录并授权队列。\n`);
          await saveJobMetadata(job);
          summary.started += accounts.length;
        });
      }

      sub2ApiMonitorState.lastCheckAt = new Date().toISOString();
      sub2ApiMonitorState.lastResult = summary;
      await persistSub2ApiMonitorConfiguration();
      return summary;
    } catch (error) {
      sub2ApiMonitorState.lastCheckAt = new Date().toISOString();
      sub2ApiMonitorState.lastError = String(error?.message || error).slice(0, 500);
      await persistSub2ApiMonitorConfiguration().catch(() => {});
      throw error;
    } finally {
      sub2ApiMonitorState.running = false;
    }
  })().finally(() => {
    sub2ApiMonitorPromise = null;
  });
  return sub2ApiMonitorPromise;
}

function createSub2ApiAutoRepairOperation(config, accounts) {
  const validAccounts = accounts.filter((account) => {
    const id = Number(account?.id);
    return Number.isSafeInteger(id) && id > 0;
  });
  return {
    accountIds: validAccounts.map((account) => Number(account.id)),
    accounts: validAccounts,
    backend: monitorBackendIdentity(config),
    config,
    startedAt: new Date().toISOString(),
  };
}

async function retryPendingSub2ApiUploads(config, summary) {
  const backend = monitorBackendIdentity(config);
  for (const candidate of listUniqueJobs()) {
    await withEmailJobLock(candidate.email, async () => {
      const job = findJobByEmail(candidate.email);
      const pendingIds = [...new Set(job?.autoRepairPendingAccountIds || [])]
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0);
      if (
        !job
        || pendingIds.length === 0
        || job.autoRepairPendingBackend !== backend
        || !job.resultSaved
        || job.status !== "completed"
        || job.autoRepairOperation
        || isAutoRepairCoolingDown(job)
      ) return;

      const accounts = [];
      const missingIds = [];
      try {
        for (const accountId of pendingIds) {
          const account = await getSub2ApiAccount(config, accountId);
          if (account) accounts.push(account);
          else missingIds.push(accountId);
        }
      } catch (error) {
        job.autoRepairLastAttemptAt = new Date().toISOString();
        job.autoRepairLastError = String(error?.message || error).slice(0, 500);
        appendJobLog(job, `[monitor] 读取待重传的 Sub2API 账号失败：${job.autoRepairLastError}。\n`);
        touch(job);
        await saveJobMetadata(job);
        return;
      }

      if (missingIds.length) {
        const missing = new Set(missingIds);
        job.autoRepairPendingAccountIds = pendingIds.filter((id) => !missing.has(id));
        appendJobLog(job, `[monitor] ${missingIds.length} 条待重传账号已从 Sub2API 删除，已停止重试。\n`);
      }
      if (!accounts.length) {
        job.autoRepairPendingBackend = null;
        job.autoRepairLastError = null;
        touch(job);
        await saveJobMetadata(job);
        return;
      }

      job.autoRepairOperation = createSub2ApiAutoRepairOperation(config, accounts);
      job.autoRepairLastAttemptAt = new Date().toISOString();
      appendJobLog(job, `[monitor] 正在重传 ${accounts.length} 条上次未完成的 Sub2API 更新，不重复登录。\n`);
      if (await finishSub2ApiAutoRepairSuccess(job)) summary.updated += accounts.length;
    });
  }
}

async function getSub2ApiAccount(config, accountId) {
  try {
    const payload = await requestSub2Api(config, `/api/v1/admin/accounts/${accountId}`);
    const account = payload?.data && typeof payload.data === "object" ? payload.data : payload;
    if (!account || Number(account.id) !== Number(accountId)) {
      throw new Error(`Sub2API 账号 ${accountId} 返回数据不完整`);
    }
    return account;
  } catch (error) {
    if (error?.remoteStatus === 404) return null;
    throw error;
  }
}

async function listSub2ApiErrorAccounts(config) {
  const accounts = [];
  let page = 1;
  let pages = 1;
  do {
    const query = new URLSearchParams({
      page: String(page),
      page_size: "100",
      platform: "openai",
      status: "error",
    });
    const payload = await requestSub2Api(config, `/api/v1/admin/accounts?${query}`);
    const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
    const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
    accounts.push(...items.filter((account) => account && String(account.platform || "openai") === "openai" && String(account.status || "error") === "error"));
    const reportedPages = Number(data?.pages);
    pages = Number.isSafeInteger(reportedPages) && reportedPages > 0
      ? reportedPages
      : items.length >= 100 ? page + 1 : page;
    page += 1;
  } while (page <= pages && page <= 1_000);
  return accounts;
}

function sub2ApiAccountEmail(account) {
  const direct = [account?.credentials?.email, account?.extra?.email]
    .map((value) => String(value || "").trim().toLowerCase())
    .find(isEmail);
  if (direct) return direct;
  const match = String(account?.name || "").toLowerCase().match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  return match && isEmail(match[0]) ? match[0] : null;
}

function isSub2ApiAccountInMonitoredGroups(account, groupIds) {
  if (!groupIds.length) return true;
  const accountGroupIds = [
    ...(Array.isArray(account?.group_ids) ? account.group_ids : []),
    ...(Array.isArray(account?.account_groups) ? account.account_groups.map((item) => item?.group_id) : []),
  ].map(Number).filter(Number.isSafeInteger);
  return groupIds.some((id) => accountGroupIds.includes(Number(id)));
}

function monitorBackendIdentity(config) {
  return crypto.createHash("sha256").update(String(config?.baseUrl || "")).digest("hex").slice(0, 24);
}

function isAutoRepairCoolingDown(job) {
  if (!job.autoRepairLastAttemptAt || !Number.isFinite(SUB2API_AUTO_REPAIR_COOLDOWN_MS) || SUB2API_AUTO_REPAIR_COOLDOWN_MS <= 0) return false;
  return Date.now() - new Date(job.autoRepairLastAttemptAt).getTime() < SUB2API_AUTO_REPAIR_COOLDOWN_MS;
}

function getAutoRepairEligibility(job) {
  if (job.skipPool) return { eligible: false, reason: "该账号仅授权，不同步到号池或参与号池自动修复" };
  if (job.autoRetryPaused) return { eligible: false, reason: "该账号已转人工处理，后续不再自动重试，请手动输入邮箱验证码或重新授权" };
  if (job.autoRepairBlocked) return { eligible: false, reason: "账号已确认封禁、删除或永久停用" };
  if (!job.lastAuthAutomated) return { eligible: false, reason: job.lastAuthAutomationReason || "上次授权不是全自动完成" };
  const requirements = job.lastAuthRequirements || {};
  if (requirements.password && !job.password) return { eligible: false, reason: "已保存的密码无法读取" };
  if (requirements.emailOtp && !job.mailApiUrl) return { eligible: false, reason: "缺少可自动收取邮箱验证码的 API" };
  if (requirements.mfa && !job.totpSecret) return { eligible: false, reason: "已保存的 2FA 密钥无法读取" };
  if (!job.password && !job.mailApiUrl) return { eligible: false, reason: "缺少可自动登录的密码或邮件收码 API" };
  if (job.hasTotpCredential && !job.totpSecret) return { eligible: false, reason: "2FA 密钥在当前系统上无法恢复" };
  return { eligible: true, reason: "上次完整登录全自动完成，所需资料仍可用" };
}

function finishSub2ApiAutoRepairSuccess(job) {
  const operationPromise = performSub2ApiAutoRepairSuccess(job);
  sub2ApiAutoRepairPromises.add(operationPromise);
  void operationPromise.then(
    () => sub2ApiAutoRepairPromises.delete(operationPromise),
    () => sub2ApiAutoRepairPromises.delete(operationPromise),
  );
  return operationPromise;
}

async function performSub2ApiAutoRepairSuccess(job) {
  const operation = job.autoRepairOperation;
  if (!operation) return false;
  job.autoRepairPendingAccountIds = [...new Set(operation.accountIds)];
  job.autoRepairPendingBackend = operation.backend;
  try {
    const payload = await buildSub2ApiUploadPayload([job]);
    const localAccount = payload.accounts.find((account) => sub2ApiAccountEmail(account) === job.email.toLowerCase())
      || payload.accounts[0];
    if (!localAccount?.credentials) throw new Error("新授权文件中没有可更新的账号凭据");

    const pendingIds = new Set(job.autoRepairPendingAccountIds);
    for (const remoteAccount of operation.accounts) {
      const accountId = Number(remoteAccount.id);
      if (!Number.isSafeInteger(accountId) || accountId <= 0) continue;
      const credentials = {
        ...(remoteAccount.credentials && typeof remoteAccount.credentials === "object" ? remoteAccount.credentials : {}),
        ...localAccount.credentials,
      };
      const extra = {
        ...(remoteAccount.extra && typeof remoteAccount.extra === "object" ? remoteAccount.extra : {}),
        codex_fingerprint_mode: operation.config.codexFingerprintMode,
      };
      await requestSub2Api(operation.config, `/api/v1/admin/accounts/${accountId}`, {
        method: "PUT",
        body: JSON.stringify({ credentials, extra }),
      });
      await requestSub2Api(operation.config, `/api/v1/admin/accounts/${accountId}/clear-error`, {
        method: "POST",
        body: "{}",
      });
      await requestSub2Api(operation.config, `/api/v1/admin/accounts/${accountId}/schedulable`, {
        method: "POST",
        body: JSON.stringify({ schedulable: true }),
      });
      pendingIds.delete(accountId);
      job.autoRepairPendingAccountIds = [...pendingIds];
    }

    job.autoRepairLastSuccessAt = new Date().toISOString();
    job.autoRepairLastError = null;
    job.autoRepairPendingAccountIds = [];
    job.autoRepairPendingBackend = null;
    job.autoRepairOperation = null;
    clearAutoRepairBlock(job);
    appendJobLog(job, `[monitor] 已用新授权覆盖更新 Sub2API 中的 ${operation.accountIds.length} 条账号记录。\n`);
    touch(job);
    await saveJobMetadata(job);
    return true;
  } catch (error) {
    job.autoRepairLastAttemptAt = new Date().toISOString();
    job.autoRepairLastError = String(error?.message || error).slice(0, 500);
    job.autoRepairOperation = null;
    appendJobLog(job, `[monitor] 新授权已生成，但更新 Sub2API 失败：${job.autoRepairLastError}。下次巡检会优先重传，不会重复登录。\n`);
    touch(job);
    await saveJobMetadata(job);
    return false;
  }
}

async function finishSub2ApiAutoRepairFailure(job) {
  if (!job.autoRepairOperation) return;
  const operation = job.autoRepairOperation;
  job.autoRepairOperation = null;
  job.autoRepairLastAttemptAt = new Date().toISOString();
  job.autoRepairLastError = job.autoRepairBlockedReason || job.lastError || "自动重新登录并授权未完成";
  appendJobLog(job, job.autoRepairBlocked
    ? "[monitor] 自动授权确认账号已永久不可用，已停止后续巡检。\n"
    : `[monitor] 本次自动授权未完成，${Math.max(1, Math.round(SUB2API_AUTO_REPAIR_COOLDOWN_MS / 60_000))} 分钟内不会重复启动。\n`);
  if (!job.autoRepairBlocked) {
    job.autoRepairPendingAccountIds = [];
    job.autoRepairPendingBackend = operation.backend;
  }
  touch(job);
  await saveJobMetadata(job);
}

async function exportSourceAccounts(res, ids, format, { markExported = true } = {}) {
  if (format !== undefined && format !== "credentials" && format !== "account" && format !== "sms") throw httpError(400, "不支持的导出格式");
  const selected = resolveSelectedJobs(ids);
  const lines = [];
  for (const job of selected) {
    let password = job.password || "";
    let totpSecret = job.totpSecret || "";
    let proxyUrl = job.proxyUrl || "";
    if ((!password && job.hasPasswordCredential) || (!totpSecret && job.hasTotpCredential) || (format === "sms" && !proxyUrl && job.proxyProtected)) {
      const storedCredentials = await loadStoredLoginCredentials(job.email);
      password ||= storedCredentials.password;
      totpSecret ||= storedCredentials.totpSecret;
      proxyUrl ||= storedCredentials.proxyUrl || "";
    }
    if ((job.loginMode === "password" || job.hasPasswordCredential) && !password) {
      throw httpError(409, `${job.email} 的密码未能从系统安全凭据存储读取，请重新导入该账号资料`);
    }
    if (job.hasTotpCredential && !totpSecret) {
      throw httpError(409, `${job.email} 的 2FA 密钥未能从系统安全凭据存储读取，请重新导入该账号资料`);
    }
    if (format === "credentials") {
      lines.push(`${job.email}----${password}----${totpSecret}`);
      continue;
    }
    if (format === "account") {
      const mailUrl = job.mailApiUrl || job.mailRequestBody || "";
      const parts = [job.email, password, totpSecret];
      if (mailUrl) parts.push(mailUrl);
      lines.push(parts.join("----"));
      continue;
    }
    if (format === "sms") {
      const mailUrl = job.mailApiUrl || job.mailRequestBody || "";
      const parts = [job.email, password, totpSecret];
      if (mailUrl || proxyUrl) parts.push(mailUrl);
      if (proxyUrl) parts.push(proxyUrl);
      lines.push(parts.join("----"));
      continue;
    }
    if (password) {
      const parts = [job.email, password];
      if (job.mailRequestBody) parts.push(job.mailRequestBody);
      else if (job.mailApiUrl) parts.push(job.mailApiUrl);
      if (totpSecret) parts.push(totpSecret);
      lines.push(parts.join("----"));
      continue;
    }
    if (job.mailRequestBody) {
      lines.push(totpSecret
        ? `${job.email}----${job.mailRequestBody}----${totpSecret}`
        : `${job.email}----${job.mailRequestBody}`);
      continue;
    }
    if (job.mailApiUrl) {
      lines.push(totpSecret
        ? `${job.email}----${job.mailApiUrl}----${totpSecret}`
        : `${job.email}----${job.mailApiUrl}`);
      continue;
    }
    if (job.loginMode === "manual") {
      throw httpError(409, `${job.email} 是旧版本任务，原始登录资料未保存，请重新导入该账号资料后再导出`);
    }
    lines.push(totpSecret ? `${job.email}--------${totpSecret}` : job.email);
  }
  if (markExported) {
    const exportedAt = new Date().toISOString();
    await Promise.all(selected.map(async (job) => {
      job.exportedAt = exportedAt;
      if (job.nurture) {
        job.nurtureTags = normalizeNurtureTags([...(job.nurtureTags || []), "已导出"]);
        job.nurtureStatus = "stopped";
        job.nurtureNextKeepaliveAt = null;
        job.nurtureLastError = null;
        appendJobLog(job, "[keepalive] 账号已导出，已立即关闭保活。\n");
      }
      touch(job);
      await saveJobMetadata(job);
    }));
  }
  const payload = Buffer.from(`\uFEFF${lines.join("\n")}\n`, "utf8");
  res.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "content-disposition": `attachment; filename="chatgpt-account-source-${lines.length}-accounts-${downloadTimestamp()}.txt"`,
    "content-length": payload.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

function latestJobLogPreview(logs) {
  const lines = String(logs || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^\[proxy-exit\]|^\[proxy-session-attempt\]/i.test(line));
  if (!lines.length) return null;
  const last = lines[lines.length - 1].replace(/^\[[^\]]+\]\s*/, "").trim();
  return last ? last.slice(0, 110) : null;
}

function publicJob(job) {
  const autoRepair = getAutoRepairEligibility(job);
  return {
    id: job.id,
    email: job.email,
    lastLogLine: latestJobLogPreview(job.logs),
    skipPool: Boolean(job.skipPool),
    localBatchColor: (job.skipPool || job.sessionOnly) ? normalizeLocalBatchColor(job.localBatchColor) : null,
    localBatchId: (job.skipPool || job.sessionOnly) ? normalizeLocalBatchId(job.localBatchId) : null,
    poolGroupIds: job.poolGroupIds,
    forcePriority: job.forcePriority === true,
    status: job.status,
    prompt: job.status === "queued"
      ? `排队中，前方还有 ${Math.max(0, getQueuePosition(job) - 1)} 条任务`
      : job.prompt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    lastOperationAt: job.lastOperationAt || job.createdAt,
    lastOperationType: job.lastOperationType || "initial_authorization",
    completedAt: job.completedAt,
    lastError: job.lastError,
    canDownload: Boolean(job.resultSaved),
    nurture: Boolean(job.nurture),
    halfPriceMode: Boolean(job.halfPriceMode),
    autoChangeEmail: Boolean(job.autoChangeEmail),
    halfPriceUsed: Boolean(job.halfPriceUsed),
    halfPriceUsedAt: job.halfPriceUsedAt || null,
    hasShareToken: Boolean(job.shareToken),
    shareToken: job.shareToken || null,
    nurtureTags: Array.isArray(job.nurtureTags) ? job.nurtureTags : [],
    nurtureStatus: job.nurture ? (job.nurtureStatus || (job.sessionReady ? "alive" : "pending")) : null,
    nurtureLastKeepaliveAt: job.nurtureLastKeepaliveAt || null,
    nurtureNextKeepaliveAt: job.nurtureNextKeepaliveAt || null,
    nurtureKeepaliveCount: Number(job.nurtureKeepaliveCount || 0),
    nurtureLastError: job.nurtureLastError || null,
    nurtureKeepaliveBusy: sessionKeepalive.isInFlight(job.id),
    nurtureSubscription: job.nurtureSubscription || null,
    clearOtherSessions: Boolean(job.clearOtherSessions),
    otherSessionsCleared: Boolean(job.otherSessionsCleared),
    exported: isJobExported(job),
    exportedAt: job.exportedAt || null,
    sessionOnly: Boolean(job.sessionOnly),
    sessionReady: Boolean(job.sessionReady),
    loginMode: job.loginMode || (job.mailApiUrl ? "email_otp" : "manual"),
    hasTotpKey: Boolean(job.totpSecret || job.hasTotpCredential),
    autoEmailOtp: Boolean(job.mailApiUrl),
    mailStatus: job.mailStatus,
    mailApiError: job.mailApiError,
    currentPhone: job.currentPhone,
    phoneError: job.phoneError,
    totpSetupSecret: job.status === "totp_setup_otp" ? job.totpSetupSecret : null,
    totpSetupUri: job.status === "totp_setup_otp" ? job.totpSetupUri : null,
    totpSetupError: job.totpSetupError || null,
    passwordAddError: job.passwordAddError || null,
    passwordAddedAt: job.passwordAddedAt || null,
    canChangeEmail: canChangeEmail(job),
    emailChangeError: job.emailChangeError || null,
    emailChangeReviewAt: job.emailChangeReviewAt || null,
    emailChangeRemotePending: Boolean(job.emailChangeRemotePending),
    pendingNewEmail: job.pendingNewEmail || null,
    emailRenamedFrom: job.emailRenamedFrom || null,
    smsProviderId: job.smsProviderId,
    smsProviderName: job.smsProviderName,
    smsServiceLabel: job.smsServiceLabel,
    smsStatus: job.smsStatus,
    smsError: job.smsError,
    smsCanSwitch: job.smsStatus === "error" && job.status === "phone_otp" && Boolean(job.smsClient && job.smsCanSwitch),
    smsRecoverSwitch: job.smsStatus === "error" && job.status === "phone_otp" && Boolean(job.smsClient && job.smsRecoverSwitch),
    smsNextRetryAt: job.smsNextRetryAt || null,
    smsSessionRetained: Boolean(job.smsClient?.retainsSession),
    smsAttempt: Number.isSafeInteger(job.smsAttempt) ? job.smsAttempt : null,
    smsRemainingSwitches: Number.isSafeInteger(job.smsRemainingSwitches) ? job.smsRemainingSwitches : null,
    securityCheckRequired: Boolean(job.securityCheckRequired),
    canRetry: ["failed", "canceled", "reauth_required", "resume_available"].includes(job.status),
    canResume: job.status === "resume_available",
    canRegenerate: job.status === "completed" && job.resultSaved,
    canForceRelogin: canForceRelogin(job),
    canSetupTotp: canSetupTotp(job),
    canRotateTotp: canRotateTotp(job),
    canAddPassword: canAddPassword(job),
    restartRequired: job.restartRequired,
    proxyConfigured: Boolean(job.proxyUrl || job.activeProxyUrl || autoProxy.isEnabled()),
    proxyProtected: Boolean(job.proxyUrl || job.activeProxyUrl || job.proxyProtected || job.proxyIp),
    proxyIp: job.proxyIp || null,
    proxyCountry: job.proxyCountry || null,
    autoRepairEligible: autoRepair.eligible,
    autoRetryPaused: Boolean(job.autoRetryPaused),
    autoRepairEligibilityReason: autoRepair.reason,
    autoRepairBlocked: Boolean(job.autoRepairBlocked),
    autoRepairBlockedReason: job.autoRepairBlockedReason || null,
    autoRepairLastAttemptAt: job.autoRepairLastAttemptAt || null,
    autoRepairLastSuccessAt: job.autoRepairLastSuccessAt || null,
    autoRepairLastError: job.autoRepairLastError || null,
    attempt: job.attempt,
    queuePosition: job.status === "queued" ? getQueuePosition(job) : 0,
  };
}

function publicSelectionJob(job) {
  return {
    id: job.id,
    email: job.email,
    status: job.status,
    nurture: Boolean(job.nurture),
    halfPriceMode: Boolean(job.halfPriceMode),
    autoChangeEmail: Boolean(job.autoChangeEmail),
    halfPriceUsed: Boolean(job.halfPriceUsed),
    halfPriceUsedAt: job.halfPriceUsedAt || null,
    hasShareToken: Boolean(job.shareToken),
    shareToken: job.shareToken || null,
    nurtureTags: Array.isArray(job.nurtureTags) ? job.nurtureTags : [],
    nurtureStatus: job.nurture ? (job.nurtureStatus || (job.sessionReady ? "alive" : "pending")) : null,
    exported: isJobExported(job),
    skipPool: Boolean(job.skipPool),
    sessionOnly: Boolean(job.sessionOnly),
    sessionReady: Boolean(job.sessionReady),
    autoRepairBlocked: Boolean(job.autoRepairBlocked),
    createdAt: job.createdAt,
    lastOperationAt: job.lastOperationAt || job.createdAt,
    canDownload: Boolean(job.resultSaved),
    canRetry: ["failed", "canceled", "reauth_required", "resume_available"].includes(job.status),
    canRegenerate: job.status === "completed" && job.resultSaved,
    canForceRelogin: canForceRelogin(job),
    canSetupTotp: canSetupTotp(job),
    canRotateTotp: canRotateTotp(job),
    canAddPassword: canAddPassword(job),
    canChangeEmail: canChangeEmail(job),
    emailRenamedFrom: job.emailRenamedFrom || null,
  };
}

function canForceRelogin(job) {
  return ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status);
}

function canSetupTotp(job) {
  if (job.totpSecret || job.hasTotpCredential || job.totpKnownEnabled) return false;
  if (job.status === "completed" && job.resultSaved) return true;
  return Boolean(job.loginCheckpointAvailable)
    && ["phone", "phone_otp", "resume_available", "failed", "canceled", "reauth_required"].includes(job.status);
}

function canRotateTotp(job) {
  if (job.deleted) return false;
  if (!["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status)) return false;
  return Boolean(job.totpSecret || job.hasTotpCredential || job.totpKnownEnabled || job.sessionReady || job.resultSaved);
}

function canAddPassword(job) {
  if (job.password || job.hasPasswordCredential) return false;
  if (job.status === "completed" && job.resultSaved) return true;
  return Boolean(job.loginCheckpointAvailable)
    && ["phone", "phone_otp", "resume_available", "failed", "canceled", "reauth_required"].includes(job.status);
}

function canChangeEmail(job) {
  return ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status);
}

function setStage(job, status, prompt) {
  if (isTerminalStatus(job.status)) return;
  job.status = status;
  job.prompt = prompt;
  job.lastError = null;
  touch(job);
}

function failJob(job, message) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "流程失败";
  job.lastError = message;
  if (isPermanentAccountFailure(message)) markAutoRepairBlocked(job, message);
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

function beginAuthorizationAutomationAttempt(job, source) {
  job.authAutomationAttempt = {
    source,
    startedAt: new Date().toISOString(),
    requirements: { password: false, emailOtp: false, mfa: false },
    automatic: { password: false, emailOtp: false, mfa: false },
    manual: { password: false, emailOtp: false, mfa: false },
  };
}

function markAuthorizationRequirement(job, field) {
  if (!job.authAutomationAttempt?.requirements || !Object.hasOwn(job.authAutomationAttempt.requirements, field)) return;
  job.authAutomationAttempt.requirements[field] = true;
}

function markAuthorizationAutomatic(job, field) {
  if (!job.authAutomationAttempt?.automatic || !Object.hasOwn(job.authAutomationAttempt.automatic, field)) return;
  job.authAutomationAttempt.automatic[field] = true;
}

function markAuthorizationManual(job, field) {
  if (!job.authAutomationAttempt?.manual || !Object.hasOwn(job.authAutomationAttempt.manual, field)) return;
  job.authAutomationAttempt.manual[field] = true;
}

function completeAuthorizationAutomationAttempt(job) {
  const attempt = job.authAutomationAttempt;
  if (!attempt) return;
  const reasons = [];
  for (const [field, label] of [["password", "密码"], ["emailOtp", "邮箱验证码"], ["mfa", "登录 2FA 验证码"]]) {
    if (attempt.manual[field]) reasons.push(`${label}由用户手动输入`);
    else if (attempt.requirements[field] && !attempt.automatic[field]) reasons.push(`${label}未记录为自动完成`);
  }
  const hasAutomaticLoginSource = attempt.requirements.password
    || attempt.requirements.emailOtp
    || Boolean(job.password || job.mailApiUrl);
  if (!hasAutomaticLoginSource) reasons.push("没有可用于下次自动登录的密码或邮件收码接口");

  job.lastAuthAutomated = reasons.length === 0;
  job.lastAuthAutomationReason = reasons.length ? reasons.join("；") : "上次完整登录未需要人工输入密码、邮箱码或登录 2FA";
  job.lastAuthAutomatedAt = new Date().toISOString();
  job.lastAuthRequirements = { ...attempt.requirements };
  job.authAutomationAttempt = null;
  appendJobLog(job, job.autoRetryPaused
    ? "[automation] 该账号已转人工处理，继续保留停止自动重试状态。\n"
    : job.lastAuthAutomated
      ? "[automation] 本次完整登录已记录为可自动修复。\n"
      : `[automation] 本次完整登录不可自动修复：${job.lastAuthAutomationReason}。\n`);
}

function clearAutoRepairBlock(job) {
  job.autoRepairBlocked = false;
  job.autoRepairBlockedReason = null;
  job.autoRepairBlockedAt = null;
}

function markAutoRepairBlocked(job, reason) {
  job.autoRepairBlocked = true;
  job.autoRepairBlockedReason = String(reason || "账号已被永久停用").slice(0, 500);
  job.autoRepairBlockedAt = new Date().toISOString();
  job.autoRepairLastError = job.autoRepairBlockedReason;
  job.autoRepairPendingAccountIds = [];
  job.autoRepairPendingBackend = null;
  job.autoRepairOperation = null;
  appendJobLog(job, "[monitor] 已确认账号被封禁、删除或永久停用，后续号池巡检将直接跳过。\n");
}

function isPermanentAccountFailure(message) {
  const text = String(message || "");
  return /(?:account|user)_(?:deactivated|deleted|suspended|disabled)|(?:your|this) account (?:has been|is) (?:deleted|deactivated|suspended|disabled)|account has been (?:deleted|deactivated|suspended|disabled)|deleted or deactivated|do not have an account because it has been deleted/i.test(text);
}

function requireStage(job, expected) {
  if (job.status !== expected) {
    throw httpError(409, `The flow is currently at ${job.status}, not ${expected}`);
  }
}

function touch(job) {
  job.updatedAt = new Date().toISOString();
}

function recordJobOperation(job, type, at = new Date().toISOString()) {
  job.lastOperationAt = at;
  job.lastOperationType = type;
}

function sanitizeLog(text) {
  return String(text)
    .replace(/([?&](?:code|token|state|csrf|nonce|otp|login_hint|code_challenge)=)[^&\s]+/gi, "$1<redacted>")
    .replace(/(access_token|refresh_token|id_token|password|totp_secret|2fa_key)\s*[=:]\s*[^\s,}]+/gi, "$1=<redacted>");
}

function isActive(status) {
  return !isTerminalStatus(status);
}

function occupiesActiveSlot(job) {
  return isActive(job.status) && job.status !== "queued" && !isWaitingForManualEmail(job);
}

function isWaitingForManualEmail(job) {
  return job.status === "email_otp" && job.manualEmailWaiting === true;
}

function taskConcurrencyOptions() {
  return {
    tasksLimit: TASKS_MAX_ACTIVE_JOBS,
    nurtureLimit: NURTURE_MAX_ACTIVE_JOBS,
    halfpriceLimit: HALFPRICE_MAX_ACTIVE_JOBS,
    idleBorrow: IDLE_BORROW_SLOTS,
    isActiveSlot: occupiesActiveSlot,
  };
}

function requireManualEmailSlot(job) {
  if (!isWaitingForManualEmail(job)) return;
  if (shuttingDown) throw httpError(503, `${job.email}：服务正在关闭，请稍后手动重新授权`);
  const summary = getLaneConcurrencyState([...jobs.values()], jobConcurrencyLane(job), taskConcurrencyOptions());
  if (summary.available <= 0) {
    throw httpError(409, `${job.email}：当前并发名额已满，请等待进行中任务结束后再次提交验证码或重发`);
  }
}

function getQueuePosition(job) {
  return getLaneQueuePosition([...jobs.values()], job);
}

function isTerminalStatus(status) {
  return ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(status);
}

function uniqueByJson(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function listUniqueJobs() {
  const seen = new Set();
  return [...jobs.values()].sort(sortNewestFirst).filter((job) => {
    const key = job.email.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function findJobByEmail(email) {
  const key = String(email || "").toLowerCase();
  return listUniqueJobs().find((job) => job.email.toLowerCase() === key) || null;
}

async function withEmailPairLock(left, right, operation) {
  const emails = [...new Set([left, right].map((value) => String(value || "").trim().toLowerCase()).filter(Boolean))].sort();
  if (!emails.length) return operation();
  if (emails.length === 1) return withEmailJobLock(emails[0], operation);
  return withEmailJobLock(emails[0], () => withEmailJobLock(emails[1], operation));
}

async function withEmailJobLock(email, operation) {
  const key = String(email || "").trim().toLowerCase();
  const previous = emailJobLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  emailJobLocks.set(key, current);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (emailJobLocks.get(key) === current) emailJobLocks.delete(key);
  }
}

function resolveSelectedJobs(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw httpError(400, "请至少选择一条任务");
  const uniqueIds = [...new Set(ids.map((id) => String(id)))];
  if (uniqueIds.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多操作 ${MAX_BATCH_JOBS} 条任务`);
  const selected = uniqueIds.map((id) => jobs.get(id));
  if (selected.some((job) => !job)) throw httpError(404, "部分任务不存在，请刷新页面后重试");
  return selected;
}

async function deleteJobsByEmail(email) {
  const matching = [...jobs.values()].filter((job) => job.email.toLowerCase() === email);
  const directories = new Set();
  matching.forEach((job) => {
    job.deleted = true;
    deletedJobIds.add(job.id);
    stopMailPolling(job);
    releaseSmsNumber(job, "idle");
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    directories.add(path.dirname(job.outputPath));
    jobs.delete(job.id);
  });
  await Promise.allSettled(matching.map((job) => job.metadataWritePromise).filter(Boolean));
  await Promise.all([
    ...[...directories].map((directory) => fs.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    })),
    deleteStoredLoginCredentials(email),
  ]);
  scheduleQueuedJobs();
}

function downloadTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function syncCompletedOutputs(force = false) {
  if (!force && Date.now() - lastOutputSyncAt < 2_000) return;
  if (outputSyncPromise) return outputSyncPromise;
  outputSyncPromise = (async () => {
    lastOutputSyncAt = Date.now();
    let entries = [];
    try {
      entries = await fs.readdir(OUTPUT_ROOT, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
      if (jobs.has(entry.name) || deletedJobIds.has(entry.name)) return;
      const outputDir = path.join(OUTPUT_ROOT, entry.name);
      const outputPath = path.join(outputDir, "sub2api-import-oauth.json");
      const sessionPath = path.join(outputDir, "chatgpt-session.json");
      const checkpointPath = path.join(outputDir, LOGIN_CHECKPOINT_FILENAME);
      const totpResultPath = path.join(outputDir, TOTP_SETUP_RESULT_FILENAME);
      const passwordAddResultPath = path.join(outputDir, PASSWORD_ADD_RESULT_FILENAME);
      const emailChangeResultPath = path.join(outputDir, EMAIL_CHANGE_RESULT_FILENAME);
      let metadata = {};
      try {
        metadata = JSON.parse(await fs.readFile(path.join(outputDir, JOB_META_FILENAME), "utf8"));
      } catch {}

      if (metadata.session_only === true) {
        try {
          const [sessionRaw, stat] = await Promise.all([fs.readFile(sessionPath, "utf8"), fs.stat(sessionPath)]);
          const email = String(metadata.email || "").trim().toLowerCase();
          if (!isEmail(email)) return;
          const savedSession = JSON.parse(sessionRaw);
          if (savedSession.version !== 1 || savedSession.email?.toLowerCase() !== email || !Array.isArray(savedSession.cookies)) throw new Error("Saved session does not match task");
          const storedCredentials = await loadStoredLoginCredentials(email);
          const restoredAt = stat.mtime.toISOString();
          if (jobs.has(entry.name) || deletedJobIds.has(entry.name)) return;
          jobs.set(entry.name, {
            id: entry.name,
            email,
            status: "completed",
            prompt: "Session 获取完成，可以复制 Session JSON",
            createdAt: metadata.created_at || restoredAt,
            updatedAt: metadata.updated_at || restoredAt,
            lastOperationAt: metadata.last_operation_at || restoredAt,
            lastOperationType: metadata.last_operation_type || "session_only",
            completedAt: metadata.completed_at || restoredAt,
            outputPath,
            sessionPath,
            checkpointPath,
            totpResultPath,
            passwordAddResultPath,
            emailChangeResultPath,
            logs: "[restore] 已恢复仅获取 Session 任务。\n",
            lastError: metadata.last_error || null,
            child: null,
            parserTail: "",
            resultSaved: Boolean(metadata.result_saved && (await fileExists(outputPath))),
            nurture: metadata.nurture === true,
            halfPriceMode: metadata.half_price_mode === true,
            halfPriceCheckOnly: metadata.half_price_check_only === true,
            autoChangeEmail: metadata.auto_change_email === true,
            autoChangeEmailTier: metadata.auto_change_email_tier === "long" ? "long" : "temp",
            halfPriceUsed: metadata.half_price_used === true,
            halfPriceUsedAt: metadata.half_price_used_at || null,
            shareToken: typeof metadata.share_token === "string" && /^[A-Za-z0-9_-]{32,64}$/.test(metadata.share_token) ? metadata.share_token : null,
            shareCreatedAt: metadata.share_created_at || null,
            shareProxyCountry: normalizeProxyCountry(metadata.share_proxy_country),
            nurtureTags: metadata.nurture === true ? normalizeNurtureTags(metadata.nurture_tags) : [],
            nurtureStatus: metadata.nurture === true
              ? ((metadata.half_price_mode === true || metadata.half_price_used === true || metadata.exported_at || (Array.isArray(metadata.nurture_tags) && metadata.nurture_tags.includes("已导出")))
                ? "stopped"
                : (metadata.nurture_status || "alive"))
              : null,
            nurtureLastKeepaliveAt: metadata.nurture_last_keepalive_at || restoredAt,
            nurtureNextKeepaliveAt: metadata.nurture === true
              ? ((metadata.nurture_status === "stopped" || metadata.half_price_mode === true || metadata.half_price_used === true || metadata.exported_at || (Array.isArray(metadata.nurture_tags) && metadata.nurture_tags.includes("已导出")))
                ? null
                : sessionKeepalive.clampKeepaliveAt(metadata.nurture_next_keepalive_at, metadata.nurture_last_keepalive_at || metadata.completed_at))
              : (metadata.nurture_next_keepalive_at || null),
            nurtureKeepaliveCount: Number(metadata.nurture_keepalive_count || 0),
            nurtureLastError: metadata.nurture_status === "stopped" ? null : (metadata.nurture_last_error || null),
            nurtureLastAutoReloginAt: metadata.nurture_last_auto_relogin_at || null,
            nurtureSubscription: metadata.nurture_subscription && typeof metadata.nurture_subscription === "object" ? metadata.nurture_subscription : null,
            clearOtherSessions: metadata.clear_other_sessions === true,
            otherSessionsCleared: metadata.other_sessions_cleared === true,
            exportedAt: metadata.exported_at || null,
            sessionOnly: true,
            sessionReady: true,
            skipPool: true,
            localBatchColor: normalizeLocalBatchColor(metadata.local_batch_color),
            localBatchId: normalizeLocalBatchId(metadata.local_batch_id),
            loginMode: metadata.login_mode === "password" || storedCredentials.password ? "password" : (metadata.login_mode || "manual"),
            password: storedCredentials.password,
            totpSecret: storedCredentials.totpSecret,
            ...restoredCredentialFlags(metadata, storedCredentials),
            mailApiUrl: validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null,
            mailRequestBody: typeof metadata.mail_request_body === "string" ? metadata.mail_request_body : "",
            proxyUrl: storedCredentials.proxyUrl,
            proxyProtected: Boolean(storedCredentials.proxyUrl || metadata.proxy_protected || metadata.proxy_ip),
            proxyIp: normalizeProxyIp(metadata.proxy_ip),
            proxyCountry: normalizeProxyCountry(metadata.proxy_country) || extractProxyRegionFromUrl(storedCredentials.proxyUrl),
            mailSeenCandidateKeys: new Set(),
            mailCandidateCounts: new Map(),
            mailStatus: "manual",
            mailApiError: null,
            mailPollRunning: false,
            mailPollToken: null,
            mailOtpRequestedAt: null,
            currentPhone: null,
            phoneError: null,
            restartRequired: false,
            attempt: Math.max(1, Number(metadata.attempt || 1)),
            runId: null,
            runMode: null,
            queuedMode: "session_only",
            queuedAt: null,
            queuedStartPrompt: "正在建立网页登录会话",
            fallbackInProgress: false,
            ...restoredTotpSetupState(metadata, storedCredentials),
            ...restoredProxyRiskState(metadata),
            ...restoredAutoRepairState(metadata),
            ...restoredEmailChangeState(metadata),
            loginCheckpointAvailable: false,
            securityCheckRequired: false,
            ...newSmsState(),
          });
          return;
        } catch {
          if (metadata.deleted !== true && (metadata.nurture === true || metadata.half_price_mode === true)) {
            const email = String(metadata.email || "").trim().toLowerCase();
            if (isEmail(email) && !jobs.has(entry.name) && !deletedJobIds.has(entry.name)) {
              const storedCredentials = await loadStoredLoginCredentials(email);
              const metaStat = await fs.stat(path.join(outputDir, JOB_META_FILENAME)).catch(() => null);
              const restoredAt = metadata.updated_at || metadata.created_at || metaStat?.mtime?.toISOString() || new Date().toISOString();
              const restoredStatus = metadata.status === "failed" ? "failed" : "canceled";
              const restoredNurtureStatus = metadata.nurture_status === "stopped" ? "stopped" : (restoredStatus === "failed" ? "stopped" : (metadata.nurture_status || "stopped"));
              jobs.set(entry.name, {
                id: entry.name,
                email,
                status: restoredStatus,
                prompt: metadata.prompt || (restoredStatus === "failed" ? "登录未完成" : "已手动停止"),
                createdAt: metadata.created_at || restoredAt,
                updatedAt: metadata.updated_at || restoredAt,
                lastOperationAt: metadata.last_operation_at || restoredAt,
                lastOperationType: metadata.last_operation_type || (metadata.nurture === true ? "nurture" : "session_only"),
                completedAt: metadata.completed_at || null,
                outputPath,
                sessionPath,
                checkpointPath,
                totpResultPath,
                passwordAddResultPath,
                emailChangeResultPath,
                logs: "[restore] 已恢复未完成登录的养号/半价任务。\n",
                lastError: metadata.last_error || null,
                child: null,
                parserTail: "",
                resultSaved: false,
                nurture: metadata.nurture === true,
                halfPriceMode: metadata.half_price_mode === true,
                halfPriceCheckOnly: metadata.half_price_check_only === true,
                autoChangeEmail: metadata.auto_change_email === true,
                autoChangeEmailTier: metadata.auto_change_email_tier === "long" ? "long" : "temp",
                halfPriceUsed: metadata.half_price_used === true,
                halfPriceUsedAt: metadata.half_price_used_at || null,
                shareToken: typeof metadata.share_token === "string" && /^[A-Za-z0-9_-]{32,64}$/.test(metadata.share_token) ? metadata.share_token : null,
                shareCreatedAt: metadata.share_created_at || null,
                shareProxyCountry: normalizeProxyCountry(metadata.share_proxy_country),
                nurtureTags: metadata.nurture === true ? normalizeNurtureTags(metadata.nurture_tags) : [],
                nurtureStatus: metadata.nurture === true ? restoredNurtureStatus : null,
                nurtureLastKeepaliveAt: metadata.nurture_last_keepalive_at || null,
                nurtureNextKeepaliveAt: null,
                nurtureKeepaliveCount: Number(metadata.nurture_keepalive_count || 0),
                nurtureLastError: restoredNurtureStatus === "stopped" ? null : (metadata.nurture_last_error || null),
                nurtureLastAutoReloginAt: metadata.nurture_last_auto_relogin_at || null,
                nurtureSubscription: metadata.nurture_subscription && typeof metadata.nurture_subscription === "object" ? metadata.nurture_subscription : null,
                clearOtherSessions: metadata.clear_other_sessions === true,
                otherSessionsCleared: metadata.other_sessions_cleared === true,
                exportedAt: metadata.exported_at || null,
                sessionOnly: true,
                sessionReady: false,
                skipPool: true,
                localBatchColor: normalizeLocalBatchColor(metadata.local_batch_color),
                localBatchId: normalizeLocalBatchId(metadata.local_batch_id),
                loginMode: metadata.login_mode === "password" || storedCredentials.password ? "password" : (metadata.login_mode || "manual"),
                password: storedCredentials.password,
                totpSecret: storedCredentials.totpSecret,
                ...restoredCredentialFlags(metadata, storedCredentials),
                mailApiUrl: validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null,
                mailRequestBody: typeof metadata.mail_request_body === "string" ? metadata.mail_request_body : "",
                proxyUrl: storedCredentials.proxyUrl,
                proxyProtected: Boolean(storedCredentials.proxyUrl || metadata.proxy_protected || metadata.proxy_ip),
                proxyIp: normalizeProxyIp(metadata.proxy_ip),
                proxyCountry: normalizeProxyCountry(metadata.proxy_country) || extractProxyRegionFromUrl(storedCredentials.proxyUrl),
                mailSeenCandidateKeys: new Set(),
                mailCandidateCounts: new Map(),
                mailStatus: "manual",
                mailApiError: null,
                mailPollRunning: false,
                mailPollToken: null,
                mailOtpRequestedAt: null,
                currentPhone: null,
                phoneError: null,
                restartRequired: false,
                attempt: Math.max(1, Number(metadata.attempt || 1)),
                runId: null,
                runMode: null,
                queuedMode: "session_only",
                queuedAt: null,
                queuedStartPrompt: "正在建立网页登录会话",
                fallbackInProgress: false,
                ...restoredTotpSetupState(metadata, storedCredentials),
                ...restoredProxyRiskState(metadata),
                ...restoredAutoRepairState(metadata),
                ...restoredEmailChangeState(metadata),
                loginCheckpointAvailable: false,
                securityCheckRequired: false,
                ...newSmsState(),
              });
              return;
            }
          }
        }
      }

      try {
        const [raw, stat] = await Promise.all([fs.readFile(outputPath, "utf8"), fs.stat(outputPath)]);
        const data = JSON.parse(raw);
        if (data.type !== "sub2api-data" || !Array.isArray(data.accounts) || !data.accounts.length) throw new Error("invalid output");
        const account = data.accounts[0];
        const email = metadata.email || account?.credentials?.email || account?.extra?.email || account?.name || `restored-${entry.name}`;
        const mailApiUrl = validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null;
        let storedCredentials = await loadStoredLoginCredentials(email);
        const completedAt = stat.mtime.toISOString();
        const updatedAt = metadata.updated_at || completedAt;
        const passwordRecovery = await recoverAddedPasswordCredential({
          email,
          resultPath: passwordAddResultPath,
          credentials: storedCredentials,
        });
        storedCredentials = passwordRecovery.credentials;
        const totpRecovery = await recoverActivatedTotpCredential({
          email,
          resultPath: totpResultPath,
          credentials: storedCredentials,
        });
        storedCredentials = totpRecovery.credentials;
        const restoredOperation = restoredOutputOperationState(metadata, completedAt, totpRecovery, passwordRecovery);
        const hasSession = await fileExists(sessionPath);
        if (jobs.has(entry.name) || deletedJobIds.has(entry.name)) return;
        const isNurture = metadata.nurture === true;
        const keepaliveDisabled = metadata.half_price_mode === true
          || metadata.half_price_used === true
          || Boolean(metadata.exported_at)
          || (Array.isArray(metadata.nurture_tags) && metadata.nurture_tags.includes("已导出"));
        jobs.set(entry.name, {
          id: entry.name,
          email,
          status: restoredOperation.status,
          prompt: restoredOperation.prompt,
          createdAt: metadata.created_at || completedAt,
          updatedAt,
          lastOperationAt: metadata.last_operation_at || metadata.created_at || completedAt,
          lastOperationType: metadata.last_operation_type || "initial_authorization",
          completedAt: metadata.completed_at || completedAt,
          outputPath,
          sessionPath,
          checkpointPath,
          totpResultPath,
          passwordAddResultPath,
          emailChangeResultPath,
          logs: restoredOperation.log,
          lastError: restoredOperation.lastError,
          child: null,
          parserTail: "",
          resultSaved: true,
          sessionOnly: false,
          sessionReady: hasSession,
          nurture: isNurture,
          halfPriceMode: metadata.half_price_mode === true,
          halfPriceCheckOnly: metadata.half_price_check_only === true,
          autoChangeEmail: metadata.auto_change_email === true,
          autoChangeEmailTier: metadata.auto_change_email_tier === "long" ? "long" : "temp",
          halfPriceUsed: metadata.half_price_used === true,
          halfPriceUsedAt: metadata.half_price_used_at || null,
          shareToken: typeof metadata.share_token === "string" && /^[A-Za-z0-9_-]{32,64}$/.test(metadata.share_token) ? metadata.share_token : null,
          shareCreatedAt: metadata.share_created_at || null,
          shareProxyCountry: normalizeProxyCountry(metadata.share_proxy_country),
          nurtureStatus: isNurture
            ? (keepaliveDisabled ? "stopped" : (metadata.nurture_status || (hasSession ? "alive" : "stopped")))
            : null,
          nurtureLastKeepaliveAt: metadata.nurture_last_keepalive_at || null,
          nurtureNextKeepaliveAt: isNurture
            ? ((metadata.nurture_status === "stopped" || keepaliveDisabled || !hasSession)
              ? null
              : sessionKeepalive.clampKeepaliveAt(metadata.nurture_next_keepalive_at, metadata.nurture_last_keepalive_at || metadata.completed_at))
            : (metadata.nurture_next_keepalive_at || null),
          nurtureKeepaliveCount: Number(metadata.nurture_keepalive_count || 0),
          nurtureLastError: metadata.nurture_status === "stopped" ? null : (metadata.nurture_last_error || null),
          nurtureLastAutoReloginAt: metadata.nurture_last_auto_relogin_at || null,
          nurtureSubscription: metadata.nurture_subscription && typeof metadata.nurture_subscription === "object" ? metadata.nurture_subscription : null,
          clearOtherSessions: metadata.clear_other_sessions === true,
          otherSessionsCleared: metadata.other_sessions_cleared === true,
          loginMode: metadata.login_mode === "password" || storedCredentials.password ? "password" : (mailApiUrl ? "email_otp" : metadata.login_mode || "manual"),
          password: storedCredentials.password,
          totpSecret: storedCredentials.totpSecret,
          ...restoredCredentialFlags(metadata, storedCredentials),
          skipPool: metadata.skip_pool === true,
          localBatchColor: metadata.skip_pool === true ? normalizeLocalBatchColor(metadata.local_batch_color) : null,
          localBatchId: metadata.skip_pool === true ? normalizeLocalBatchId(metadata.local_batch_id) : null,
          poolGroupIds: metadata.pool_group_ids,
          forcePriority: metadata.force_priority === true,
          mailApiUrl,
          mailRequestBody: typeof metadata.mail_request_body === "string" ? metadata.mail_request_body : "",
          proxyUrl: storedCredentials.proxyUrl,
          proxyProtected: Boolean(storedCredentials.proxyUrl || metadata.proxy_protected || metadata.proxy_ip),
          proxyIp: normalizeProxyIp(metadata.proxy_ip),
          proxyCountry: normalizeProxyCountry(metadata.proxy_country) || extractProxyRegionFromUrl(storedCredentials.proxyUrl),
          mailSeenCandidateKeys: new Set(),
          mailCandidateCounts: new Map(),
          mailStatus: mailApiUrl ? "ready" : "manual",
          mailApiError: null,
          mailPollRunning: false,
          mailPollToken: null,
          currentPhone: metadata.sms_number || metadata.luban_number || null,
          phoneError: null,
          restartRequired: false,
          attempt: Math.max(1, Number(metadata.attempt || 1)),
          runId: null,
          runMode: null,
          fallbackInProgress: false,
          ...restoredTotpSetupState(metadata, storedCredentials),
          ...restoredProxyRiskState(metadata),
          ...restoredAutoRepairState(metadata),
          totpSetupError: restoredOperation.totpSetupError,
          passwordAddError: restoredOperation.passwordAddError,
          passwordAddedAt: metadata.password_added_at || passwordRecovery.addedAt || null,
          pendingNewPassword: null,
          totpSetupResumesAuthorization: false,
          passwordAddResumesAuthorization: false,
          ...restoredEmailChangeState(metadata),
          loginCheckpointAvailable: false,
          securityCheckRequired: Boolean(metadata.security_check_required),
          nurtureTags: normalizeNurtureTags(metadata.nurture_tags),
          exportedAt: metadata.exported_at || null,
          ...newSmsState(),
        });
        return;
      } catch {}

      try {
        const [raw, stat] = await Promise.all([fs.readFile(checkpointPath, "utf8"), fs.stat(checkpointPath)]);
        const checkpoint = JSON.parse(raw);
        if (checkpoint?.version !== 1 || typeof checkpoint.email !== "string" || !checkpoint.email) return;
        const mailApiUrl = validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null;
        const email = metadata.email || checkpoint.email;
        let storedCredentials = await loadStoredLoginCredentials(email);
        const passwordRecovery = await recoverAddedPasswordCredential({
          email,
          resultPath: passwordAddResultPath,
          credentials: storedCredentials,
        });
        storedCredentials = passwordRecovery.credentials;
        const totpRecovery = await recoverActivatedTotpCredential({
          email,
          resultPath: totpResultPath,
          credentials: storedCredentials,
        });
        storedCredentials = totpRecovery.credentials;
        const restoredAt = stat.mtime.toISOString();
        const savedStatus = String(metadata.status || "");
        const restoredStatus = metadata.session_only === true
          ? "failed"
          : passwordRecovery.recovered || totpRecovery.recovered
          ? "resume_available"
          : isTerminalStatus(savedStatus) ? savedStatus : "resume_available";
        if (jobs.has(entry.name) || deletedJobIds.has(entry.name)) return;
        jobs.set(entry.name, {
          id: entry.name,
          email,
          status: restoredStatus,
          prompt: totpRecovery.recovered
            ? "已恢复成功激活的 2FA 密钥，可以继续未完成的 Codex 授权"
            : passwordRecovery.recovered
              ? "已恢复成功添加的新密码，可以继续未完成的 Codex 授权"
            : passwordRecovery.error
              ? "原授权文件仍可下载，新密码需要重试恢复"
            : totpRecovery.error
              ? "原授权文件仍可下载，2FA 密钥需要重试恢复"
            : metadata.session_only === true
              ? "上次 Session-only 登录未完成，可重新获取 Session"
              : metadata.prompt || (restoredStatus === "resume_available"
              ? "检测到邮箱登录检查点，可以继续手机号绑定"
              : "已恢复上次操作状态，登录检查点仍然保留"),
          createdAt: metadata.created_at || restoredAt,
          updatedAt: metadata.updated_at || restoredAt,
          lastOperationAt: metadata.last_operation_at || metadata.created_at || restoredAt,
          lastOperationType: metadata.last_operation_type || "initial_authorization",
          completedAt: null,
          outputPath,
          sessionPath,
          checkpointPath,
          totpResultPath,
          passwordAddResultPath,
          emailChangeResultPath,
          logs: totpRecovery.recovered
            ? "[restore] 已从中断的 2FA 设置流程恢复并安全保存密钥。\n"
            : passwordRecovery.recovered
              ? "[restore] 已从中断的添加密码流程恢复并安全保存新密码。\n"
            : `[restore] 已恢复 ${checkpoint.stage || "unknown"} 阶段的登录检查点。\n`,
          lastError: passwordRecovery.recovered || totpRecovery.recovered
            ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权"
            : metadata.last_error || (restoredStatus === "resume_available"
              ? "上次流程在生成授权文件前中断"
              : null),
          child: null,
          parserTail: "",
          resultSaved: false,
          nurture: metadata.nurture === true,
          halfPriceMode: metadata.half_price_mode === true,
          halfPriceCheckOnly: metadata.half_price_check_only === true,
          autoChangeEmail: metadata.auto_change_email === true,
          autoChangeEmailTier: metadata.auto_change_email_tier === "long" ? "long" : "temp",
          halfPriceUsed: metadata.half_price_used === true,
          halfPriceUsedAt: metadata.half_price_used_at || null,
          shareToken: typeof metadata.share_token === "string" && /^[A-Za-z0-9_-]{32,64}$/.test(metadata.share_token) ? metadata.share_token : null,
          shareCreatedAt: metadata.share_created_at || null,
          shareProxyCountry: normalizeProxyCountry(metadata.share_proxy_country),
          nurtureTags: metadata.nurture === true ? normalizeNurtureTags(metadata.nurture_tags) : [],
          nurtureStatus: metadata.nurture === true ? (metadata.nurture_status || "pending") : null,
          nurtureLastKeepaliveAt: metadata.nurture_last_keepalive_at || null,
          nurtureNextKeepaliveAt: metadata.nurture_next_keepalive_at || null,
          nurtureKeepaliveCount: Number(metadata.nurture_keepalive_count || 0),
          nurtureLastError: metadata.nurture_last_error || null,
          nurtureLastAutoReloginAt: metadata.nurture_last_auto_relogin_at || null,
          nurtureSubscription: metadata.nurture_subscription && typeof metadata.nurture_subscription === "object" ? metadata.nurture_subscription : null,
          exportedAt: metadata.exported_at || null,
          sessionOnly: metadata.session_only === true || metadata.nurture === true,
          sessionReady: false,
          loginMode: metadata.login_mode === "password" || storedCredentials.password ? "password" : (mailApiUrl ? "email_otp" : metadata.login_mode || "manual"),
          password: storedCredentials.password,
          totpSecret: storedCredentials.totpSecret,
          ...restoredCredentialFlags(metadata, storedCredentials),
          skipPool: metadata.skip_pool === true || metadata.session_only === true,
          localBatchColor: (metadata.skip_pool === true || metadata.session_only === true) ? normalizeLocalBatchColor(metadata.local_batch_color) : null,
          localBatchId: (metadata.skip_pool === true || metadata.session_only === true) ? normalizeLocalBatchId(metadata.local_batch_id) : null,
          poolGroupIds: metadata.pool_group_ids,
          forcePriority: metadata.force_priority === true,
          mailApiUrl,
          mailRequestBody: typeof metadata.mail_request_body === "string" ? metadata.mail_request_body : "",
          proxyUrl: storedCredentials.proxyUrl,
          proxyProtected: Boolean(storedCredentials.proxyUrl || metadata.proxy_protected || metadata.proxy_ip),
          proxyIp: normalizeProxyIp(metadata.proxy_ip),
          proxyCountry: normalizeProxyCountry(metadata.proxy_country) || extractProxyRegionFromUrl(storedCredentials.proxyUrl),
          mailSeenCandidateKeys: new Set(),
          mailCandidateCounts: new Map(),
          mailStatus: mailApiUrl ? "ready" : "manual",
          mailApiError: null,
          mailPollRunning: false,
          mailPollToken: null,
          currentPhone: checkpoint.oauth?.phone || metadata.sms_number || metadata.luban_number || null,
          phoneError: null,
          restartRequired: false,
          attempt: Math.max(1, Number(metadata.attempt || 1)),
          runId: null,
          runMode: null,
          fallbackInProgress: false,
          ...restoredTotpSetupState(metadata, storedCredentials),
          ...restoredProxyRiskState(metadata),
          ...restoredAutoRepairState(metadata),
          totpSetupError: totpRecovery.error || null,
          passwordAddError: passwordRecovery.error || metadata.password_add_error || null,
          passwordAddedAt: metadata.password_added_at || passwordRecovery.addedAt || null,
          pendingNewPassword: null,
          totpSetupResumesAuthorization: false,
          passwordAddResumesAuthorization: false,
          ...restoredEmailChangeState(metadata),
          loginCheckpointAvailable: true,
          securityCheckRequired: Boolean(metadata.security_check_required),
          ...restoredSmsState(metadata),
        });
      } catch {
        if (
          !metadata.email
          || !isEmail(metadata.email)
        ) return;
        const storedCredentials = await loadStoredLoginCredentials(metadata.email);
        const mailApiUrl = validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null;
        const restoredAt = metadata.updated_at || new Date().toISOString();
        const missingStoredCredentials = restoredMissingCredentials(metadata, storedCredentials);
        const storedCredentialsMissing = missingStoredCredentials.length > 0;
        const savedStatus = String(metadata.status || "");
        const restartable = ["queued", "starting"].includes(savedStatus);
        const interrupted = Boolean(savedStatus) && !isTerminalStatus(savedStatus) && !restartable;
        const restoredStatus = metadata.session_only === true && savedStatus === "completed"
          ? "failed"
          : storedCredentialsMissing && restartable
          ? "reauth_required"
          : restartable
            ? "queued"
            : interrupted || !savedStatus
              ? "failed"
              : savedStatus;
        const restoredPrompt = metadata.session_only === true
          ? (restoredStatus === "queued" ? "服务重启后已恢复，等待重新获取 Session" : "上次 Session-only 登录未完成，可重新获取 Session")
          : storedCredentialsMissing && restartable
          ? "登录资料需要重新确认"
          : restartable
            ? "服务重启后已恢复，等待任务槽位"
            : interrupted || !savedStatus
              ? "上次流程因服务重启中断，可以重新授权"
              : metadata.prompt || "已恢复上次任务状态";
        const restoredError = storedCredentialsMissing && restartable
          ? `请重新导入或填写${missingStoredCredentials.join("、")}后重试，任务不会使用缺失的资料自动登录`
          : interrupted || !savedStatus
            ? metadata.last_error || `上次 ${savedStatus || "未知"} 阶段未完成`
            : metadata.last_error || null;
        if (jobs.has(entry.name) || deletedJobIds.has(entry.name)) return;
        jobs.set(entry.name, {
          id: entry.name,
          email: metadata.email,
          status: restoredStatus,
          prompt: restoredPrompt,
          createdAt: metadata.created_at || restoredAt,
          updatedAt: restoredAt,
          lastOperationAt: metadata.last_operation_at || metadata.created_at || restoredAt,
          lastOperationType: metadata.last_operation_type || "initial_authorization",
          completedAt: metadata.completed_at || null,
          outputPath,
          sessionPath,
          checkpointPath,
          totpResultPath,
          passwordAddResultPath,
          emailChangeResultPath,
          logs: storedCredentialsMissing && restartable
            ? `[restore] 系统安全凭据存储中无法恢复${missingStoredCredentials.join("、")}，已停止自动启动。\n`
            : restartable
              ? "[restore] 已恢复排队任务，等待可用任务槽位。\n"
              : interrupted || !savedStatus
                ? "[restore] 上次任务在生成授权文件前中断，已恢复为可重试状态。\n"
                : "[restore] 已恢复上次任务状态。\n",
          lastError: restoredError,
          child: null,
          parserTail: "",
          resultSaved: false,
          nurture: metadata.nurture === true,
          halfPriceMode: metadata.half_price_mode === true,
          halfPriceCheckOnly: metadata.half_price_check_only === true,
          autoChangeEmail: metadata.auto_change_email === true,
          autoChangeEmailTier: metadata.auto_change_email_tier === "long" ? "long" : "temp",
          halfPriceUsed: metadata.half_price_used === true,
          halfPriceUsedAt: metadata.half_price_used_at || null,
          shareToken: typeof metadata.share_token === "string" && /^[A-Za-z0-9_-]{32,64}$/.test(metadata.share_token) ? metadata.share_token : null,
          shareCreatedAt: metadata.share_created_at || null,
          shareProxyCountry: normalizeProxyCountry(metadata.share_proxy_country),
          nurtureTags: metadata.nurture === true ? normalizeNurtureTags(metadata.nurture_tags) : [],
          nurtureStatus: metadata.nurture === true ? (metadata.nurture_status || "pending") : null,
          nurtureLastKeepaliveAt: metadata.nurture_last_keepalive_at || null,
          nurtureNextKeepaliveAt: metadata.nurture_next_keepalive_at || null,
          nurtureKeepaliveCount: Number(metadata.nurture_keepalive_count || 0),
          nurtureLastError: metadata.nurture_last_error || null,
          nurtureLastAutoReloginAt: metadata.nurture_last_auto_relogin_at || null,
          nurtureSubscription: metadata.nurture_subscription && typeof metadata.nurture_subscription === "object" ? metadata.nurture_subscription : null,
          exportedAt: metadata.exported_at || null,
          sessionOnly: metadata.session_only === true || metadata.nurture === true,
          sessionReady: false,
          loginMode: metadata.login_mode === "password" || storedCredentials.password ? "password" : (mailApiUrl ? "email_otp" : metadata.login_mode || "manual"),
          password: storedCredentials.password,
          totpSecret: storedCredentials.totpSecret,
          ...restoredCredentialFlags(metadata, storedCredentials),
          skipPool: metadata.skip_pool === true || metadata.session_only === true,
          localBatchColor: (metadata.skip_pool === true || metadata.session_only === true) ? normalizeLocalBatchColor(metadata.local_batch_color) : null,
          localBatchId: (metadata.skip_pool === true || metadata.session_only === true) ? normalizeLocalBatchId(metadata.local_batch_id) : null,
          poolGroupIds: metadata.pool_group_ids,
          forcePriority: metadata.force_priority === true,
          mailApiUrl,
          mailRequestBody: typeof metadata.mail_request_body === "string" ? metadata.mail_request_body : "",
          proxyUrl: storedCredentials.proxyUrl,
          proxyProtected: Boolean(storedCredentials.proxyUrl || metadata.proxy_protected || metadata.proxy_ip),
          proxyIp: normalizeProxyIp(metadata.proxy_ip),
          proxyCountry: normalizeProxyCountry(metadata.proxy_country) || extractProxyRegionFromUrl(storedCredentials.proxyUrl),
          mailSeenCandidateKeys: new Set(),
          mailCandidateCounts: new Map(),
          mailStatus: mailApiUrl ? "baseline" : "manual",
          mailApiError: null,
          mailPollRunning: false,
          mailPollToken: null,
          currentPhone: metadata.sms_number || null,
          phoneError: null,
          restartRequired: restoredStatus === "reauth_required",
          attempt: Math.max(1, Number(metadata.attempt || 1)),
          runId: null,
          runMode: null,
          queuedMode: restoredStatus === "queued" && metadata.session_only === true
            ? "session_only"
            : restoredStatus === "queued" && metadata.queued_mode === "refresh" ? "refresh" : "full",
          queuedAt: restoredStatus === "queued" ? metadata.queued_at || restoredAt : null,
          queuedStartPrompt: metadata.session_only === true
            ? "正在建立网页登录会话"
            : metadata.queued_mode === "refresh"
            ? "正在使用已有刷新令牌直接生成新授权"
            : "正在建立登录会话",
          fallbackInProgress: false,
          ...restoredTotpSetupState(metadata, storedCredentials),
          ...restoredProxyRiskState(metadata),
          ...restoredAutoRepairState(metadata),
          passwordAddError: metadata.password_add_error || null,
          passwordAddedAt: metadata.password_added_at || null,
          pendingNewPassword: null,
          totpSetupResumesAuthorization: false,
          passwordAddResumesAuthorization: false,
          ...restoredEmailChangeState(metadata),
          loginCheckpointAvailable: Boolean(metadata.login_checkpoint_available),
          securityCheckRequired: Boolean(metadata.security_check_required),
          ...newSmsState(),
        });
      }
    }));
    for (const restoredJob of jobs.values()) {
      await recoverCompletedEmailChange(restoredJob);
      await restoreGptpluschSmsSession(restoredJob);
    }
    await emailPool.releaseUnheld([...jobs.values()].filter((job) => job.emailChangeFromPool && job.pendingNewEmail).map((job) => job.pendingNewEmail));
    if (typeof syncNextLocalBatchColorFromJobs === "function") syncNextLocalBatchColorFromJobs();
  })().finally(() => {
    outputSyncPromise = null;
  });
  return outputSyncPromise;
}

async function recoverActivatedTotpCredential({ email, resultPath, credentials }) {
  let result;
  try {
    result = JSON.parse(await fs.readFile(resultPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return { credentials, recovered: false, error: null };
    return { credentials, recovered: false, error: `2FA 结果文件无法读取：${error.message}` };
  }
  if (result?.activation_succeeded !== true || !result?.secret) {
    return { credentials, recovered: false, error: null };
  }
  try {
    const secret = normalizeTotpSecret(result.secret);
    const nextCredentials = { ...credentials, totpSecret: secret };
    const persisted = await saveStoredLoginCredentials(email, nextCredentials);
    if (!persisted) {
      return {
        credentials: nextCredentials,
        recovered: false,
        error: "2FA 已激活，但当前系统不支持持久凭据存储；结果文件已保留",
      };
    }
    await removePrivateFile(resultPath);
    return { credentials: nextCredentials, recovered: true, error: null };
  } catch (error) {
    return {
      credentials,
      recovered: false,
      error: `2FA 已激活，但密钥恢复失败：${error.message}；结果文件已保留`,
    };
  }
}

async function recoverAddedPasswordCredential({ email, resultPath, credentials }) {
  let result;
  try {
    result = JSON.parse(await fs.readFile(resultPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return { credentials, recovered: false, error: null, addedAt: null };
    return { credentials, recovered: false, error: `添加密码结果文件无法读取：${error.message}`, addedAt: null };
  }
  if (
    result?.version !== 1
    || String(result.email || "").toLowerCase() !== email.toLowerCase()
    || typeof result.password !== "string"
    || result.password.length < 12
  ) {
    return { credentials, recovered: false, error: "添加密码结果文件格式不正确", addedAt: null };
  }
  const nextCredentials = { ...credentials, password: result.password };
  try {
    const persisted = await saveStoredLoginCredentials(email, nextCredentials);
    if (!persisted) {
      return {
        credentials: nextCredentials,
        recovered: false,
        error: "密码已经添加，但当前系统不支持持久凭据存储；结果文件已保留",
        addedAt: result.added_at || null,
      };
    }
    await removePrivateFile(resultPath);
    return { credentials: nextCredentials, recovered: true, error: null, addedAt: result.added_at || null };
  } catch (error) {
    return {
      credentials,
      recovered: false,
      error: `密码已经添加，但新密码恢复失败：${error.message}；结果文件已保留`,
      addedAt: result.added_at || null,
    };
  }
}

function restoredOutputOperationState(metadata, completedAt, totpRecovery, passwordRecovery) {
  const savedStatus = String(metadata.status || "");
  const interrupted = savedStatus && !isTerminalStatus(savedStatus);
  const status = !savedStatus || savedStatus === "completed"
    ? "completed"
    : interrupted ? "failed" : savedStatus;
  if (passwordRecovery.recovered) {
    return {
      status: "completed",
      prompt: "已恢复上次成功添加的新密码，原授权文件仍可下载",
      lastError: null,
      totpSetupError: null,
      passwordAddError: null,
      log: "[restore] 已从中断的添加密码流程恢复并安全保存新密码。\n",
    };
  }
  if (passwordRecovery.error) {
    return {
      status: "completed",
      prompt: "原授权文件仍可下载，新密码需要重试恢复",
      lastError: null,
      totpSetupError: null,
      passwordAddError: passwordRecovery.error,
      log: `[restore] ${passwordRecovery.error}\n`,
    };
  }
  if (savedStatus.startsWith("password_add") || metadata.queued_mode === "password_add") {
    return {
      status: "completed",
      prompt: "服务重启中断了添加密码，原授权文件仍可下载",
      lastError: null,
      totpSetupError: null,
      passwordAddError: "添加密码尚未完成，请重新点击添加密码",
      log: "[restore] 添加密码被服务重启中断，旧授权文件未受影响。\n",
    };
  }
  if (totpRecovery.recovered) {
    return {
      status: "completed",
      prompt: "已恢复上次成功激活的 2FA 密钥，原授权文件仍可下载",
      lastError: null,
      totpSetupError: null,
      passwordAddError: null,
      log: "[restore] 已从中断的 2FA 设置流程恢复并安全保存密钥。\n",
    };
  }
  if (totpRecovery.error) {
    return {
      status: "completed",
      prompt: "原授权文件仍可下载，2FA 密钥需要重试恢复",
      lastError: metadata.last_error || null,
      totpSetupError: totpRecovery.error,
      passwordAddError: null,
      log: `[restore] ${totpRecovery.error}\n`,
    };
  }
  if (interrupted) {
    return {
      status,
      prompt: "上次操作因服务重启中断，旧授权文件仍可下载",
      lastError: metadata.last_error || `上次 ${savedStatus} 阶段未完成`,
      totpSetupError: savedStatus.startsWith("totp_") ? "服务重启时 2FA 设置未完成" : null,
      passwordAddError: savedStatus.startsWith("password_add") ? "服务重启时添加密码未完成，请重新发起" : null,
      log: "[restore] 检测到旧授权文件，同时保留了上次中断的操作状态。\n",
    };
  }
  return {
    status,
    prompt: metadata.prompt || (status === "completed"
      ? "已从本地输出目录恢复，可以下载导入文件"
      : "旧授权文件仍可下载，已恢复最近一次操作状态"),
    lastError: metadata.last_error || null,
    totpSetupError: savedStatus.startsWith("totp_") ? "服务重启时 2FA 设置未完成" : null,
    passwordAddError: metadata.password_add_error || null,
    log: `[restore] 已恢复任务状态，旧授权文件时间 ${completedAt}。\n`,
  };
}

function isEmail(value) {
  const text = String(value || "");
  if (!text || text.length > 254 || /\s/.test(text)) return false;
  const at = text.lastIndexOf("@");
  if (at <= 0 || at !== text.indexOf("@")) return false;
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (!/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local)) return false;
  const labels = domain.split(".");
  if (labels.length < 2 || labels.some((label) => (
    !label
    || label.length > 63
    || label.startsWith("-")
    || label.endsWith("-")
    || !/^[A-Z0-9-]+$/i.test(label)
  ))) return false;
  const topLevelDomain = labels.at(-1);
  if (!/^(?:[A-Z]{2,63}|XN--[A-Z0-9-]{2,59})$/i.test(topLevelDomain)) return false;
  return true;
}

function normalizeProxyIp(value) {
  const text = String(value || "").trim();
  if (!text || text.length > 64) return null;
  return isIP(text) ? text : null;
}

function normalizeProxyCountry(value) {
  const code = String(value || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1") return null;
  return code;
}

function extractProxyRegionFromUrl(proxyUrl) {
  if (!proxyUrl) return null;
  try {
    const username = decodeURIComponent(new URL(proxyUrl).username || "");
    const match = /(?:^|-)region-([A-Za-z]{2})(?=-|$)/i.exec(username);
    return match ? normalizeProxyCountry(match[1]) : null;
  } catch {
    return null;
  }
}

function resolveJobProxyCountry(job) {
  return normalizeProxyCountry(job?.proxyCountry)
    || extractProxyRegionFromUrl(job?.activeProxyUrl || job?.proxyUrl)
    || null;
}

function normalizeProxyUrl(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw httpError(400, "账号代理必须是完整的 http://、https://、socks5:// 或 socks5h:// 地址");
  }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol) || !parsed.hostname) {
    throw httpError(400, "账号代理只支持 http、https、socks5 和 socks5h 协议");
  }
  return parsed.toString();
}

function normalizeLoginCredentials(value = {}) {
  const password = typeof value.password === "string" ? value.password : "";
  const mailRequestBody = typeof value.mailRequestBody === "string" ? value.mailRequestBody : "";
  const configuredPostUrl = mailRequestConfig.method === "POST" && validateMailApiUrl(mailRequestConfig.url)
    ? mailRequestConfig.url
    : null;
  const mailApiUrl = validateMailApiUrl(value.mailApiUrl)
    ? String(value.mailApiUrl).trim()
    : mailRequestBody && configuredPostUrl
      ? configuredPostUrl
      : null;
  const totpSecret = value.totpSecret ? normalizeTotpSecret(value.totpSecret) : "";
  const loginMode = password ? "password" : "email_otp";
  return { loginMode, mailApiUrl, mailRequestBody, password, totpSecret };
}

function restoredCredentialFlags(metadata = {}, credentials = {}) {
  const hasExplicitPasswordFlag = Object.hasOwn(metadata, "has_password");
  const hasExplicitTotpFlag = Object.hasOwn(metadata, "has_totp_key");
  return {
    hasPasswordCredential: Boolean(
      credentials.password
      || (hasExplicitPasswordFlag ? metadata.has_password : metadata.login_mode === "password" && metadata.has_stored_credentials),
    ),
    hasTotpCredential: Boolean(
      credentials.totpSecret
      || (hasExplicitTotpFlag ? metadata.has_totp_key : metadata.has_stored_credentials),
    ),
  };
}

function restoredTotpSetupState(metadata = {}, credentials = {}) {
  return {
    totpSetupSecret: null,
    totpSetupUri: null,
    totpSetupError: null,
    totpKnownEnabled: Boolean(metadata.totp_known_enabled || credentials.totpSecret),
    totpSetupAttempt: 0,
    totpResultLoading: false,
  };
}

function restoredProxyRiskState(metadata = {}) {
  const count = Number(metadata.proxy_risk_retry_count || 0);
  const connectionFailures = Number(metadata.proxy_connection_failure_count || 0);
  return {
    proxyRiskRetryCount: Number.isInteger(count) && count >= 0 ? Math.min(count, MAX_PROXY_RISK_RETRIES) : 0,
    proxyConnectionFailureCount: Number.isInteger(connectionFailures) && connectionFailures >= 0
      ? Math.min(connectionFailures, MAX_PROXY_CONNECTION_FAILURES)
      : 0,
    proxyRiskRestarting: false,
    proxySessionAttemptIds: new Set(),
    proxyAttemptParserTail: "",
  };
}

function restoredAutoRepairState(metadata = {}) {
  const requirements = metadata.last_auth_requirements;
  const pendingIds = Array.isArray(metadata.auto_repair_pending_account_ids)
    ? metadata.auto_repair_pending_account_ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
    : [];
  return {
    autoRetryPaused: metadata.auto_retry_paused === true
      || (metadata.status === "email_otp" && !otpMailboxForJob({
        mailApiUrl: validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null,
        queuedMode: metadata.queued_mode,
        emailChangeSourceMailApiUrl: metadata.email_change_source_mail_api_url,
      }).url),
    lastAuthAutomated: metadata.last_auth_automated === true,
    lastAuthAutomationReason: String(metadata.last_auth_automation_reason || "旧任务没有自动化参与记录"),
    lastAuthAutomatedAt: metadata.last_auth_automated_at || null,
    lastAuthRequirements: requirements && typeof requirements === "object"
      ? {
          password: Boolean(requirements.password),
          emailOtp: Boolean(requirements.emailOtp),
          mfa: Boolean(requirements.mfa),
        }
      : null,
    authAutomationAttempt: null,
    autoRepairBlocked: metadata.auto_repair_blocked === true,
    autoRepairBlockedReason: metadata.auto_repair_blocked_reason || null,
    autoRepairBlockedAt: metadata.auto_repair_blocked_at || null,
    autoRepairLastAttemptAt: metadata.auto_repair_last_attempt_at || null,
    autoRepairLastSuccessAt: metadata.auto_repair_last_success_at || null,
    autoRepairLastError: metadata.auto_repair_last_error || null,
    autoRepairPendingAccountIds: [...new Set(pendingIds)],
    autoRepairPendingBackend: metadata.auto_repair_pending_backend || null,
    autoRepairOperation: null,
  };
}

function restoredMissingCredentials(metadata = {}, credentials = {}) {
  const missing = [];
  const passwordRequired = Object.hasOwn(metadata, "has_password")
    ? metadata.has_password
    : metadata.login_mode === "password" && metadata.has_stored_credentials;
  const totpRequired = Object.hasOwn(metadata, "has_totp_key")
    ? metadata.has_totp_key
    : metadata.has_stored_credentials && !passwordRequired;
  if (passwordRequired && !credentials.password) missing.push("密码");
  if (totpRequired && !credentials.totpSecret) missing.push("2FA 密钥");
  if (metadata.proxy_configured && !credentials.proxyUrl) missing.push("代理 IP");
  return missing;
}

function normalizeTotpSecret(value, lineNumber = null) {
  const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
  if (!/^[A-Z2-7]{16,128}$/.test(normalized)) {
    const prefix = lineNumber ? `第 ${lineNumber} 行` : "";
    throw httpError(400, `${prefix}2FA 密钥格式错误，只能包含 Base32（基础三十二进制）的 A-Z 和 2-7`);
  }
  return normalized;
}

function parseBatchEntries(value, requestConfig = {}) {
  const lines = String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw httpError(400, "请至少输入一行账号信息");
  if (lines.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多添加 ${MAX_BATCH_JOBS} 条任务`);

  const entries = lines.map((line, index) => (
    requestConfig.method === "POST" && !isEmail(line)
      ? parsePostMailAccountLine(line, index + 1, requestConfig)
      : parseSmartAccountLine(line, index + 1)
  ));

  const unique = new Map();
  entries.forEach((entry) => unique.set(entry.email.toLowerCase(), entry));
  return [...unique.values()];
}

function parsePostMailAccountLine(line, lineNumber, requestConfig) {
  if (!validateMailApiUrl(requestConfig.url)) {
    throw httpError(400, "POST 邮件接码模式需要先在控制台配置统一请求 URL");
  }
  const fields = line.split("----").map((value) => value.trim());
  if (fields.length < 2) {
    throw httpError(400, `第 ${lineNumber} 行格式错误，POST 邮件接码请使用 邮箱----编码请求体`);
  }
  const emailFields = fields.map((value, index) => ({ value, index })).filter((field) => isEmail(field.value));
  if (emailFields.length !== 1) throw httpError(400, `第 ${lineNumber} 行必须包含一个独立邮箱`);
  const emailField = emailFields[0];
  const remaining = fields
    .map((value, index) => ({ value, index }))
    .filter((field) => field.index !== emailField.index && field.value);
  if (!remaining.length) throw httpError(400, `第 ${lineNumber} 行缺少 POST 请求体`);

  let totpField = null;
  if (remaining.length >= 2) {
    const totpCandidates = remaining.filter((field) => isTotpSecretCandidate(field.value));
    if (totpCandidates.length === 1) totpField = totpCandidates[0];
  }
  const bodyAndPassword = remaining.filter((field) => field !== totpField);
  const recognizableBodies = bodyAndPassword.filter((field) => looksLikeEncodedMailRequestBody(field.value));
  const bodyField = recognizableBodies.length === 1 ? recognizableBodies[0] : bodyAndPassword.at(-1);
  const passwordFields = bodyAndPassword.filter((field) => field !== bodyField);
  if (passwordFields.length > 1) {
    throw httpError(400, `第 ${lineNumber} 行无法区分密码和 POST 请求体，请将编码请求体放在最后`);
  }
  const mailRequestBody = bodyField?.value || "";
  const password = passwordFields[0]?.value || "";
  if (Buffer.byteLength(mailRequestBody) > MAX_MAIL_REQUEST_BODY_BYTES) {
    throw httpError(400, `第 ${lineNumber} 行 POST 请求体不能超过 64 KB`);
  }
  return {
    email: emailField.value,
    loginMode: password ? "password" : "email_otp",
    mailApiUrl: requestConfig.url,
    mailRequestBody,
    password,
    totpSecret: totpField ? normalizeTotpSecret(totpField.value, lineNumber) : "",
  };
}

function looksLikeEncodedMailRequestBody(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  if (/^[{\[]/.test(text)) {
    try {
      JSON.parse(text);
      return true;
    } catch {}
  }
  if (/(?:^|&)[^=&\s]+=[^&]*(?:&|$)/.test(text) || /%[0-9A-F]{2}/i.test(text)) return true;
  const compact = text.replace(/\s+/g, "");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) && compact.length >= 12) {
    try {
      const decoded = Buffer.from(compact.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8").trim();
      return /^[{\[]/.test(decoded) || /(?:^|&)[^=&\s]+=[^&]*(?:&|$)/.test(decoded);
    } catch {}
  }
  return false;
}

function parseSmartAccountLine(line, lineNumber) {
  if (isEmail(line)) {
    return {
      email: line,
      loginMode: "email_otp",
      mailApiUrl: null,
      password: "",
      totpSecret: "",
      preserveExistingCredentials: true,
    };
  }

  const parsed = accountDelimiterCandidates(line)
    .map((delimiter) => parseAccountLineWithDelimiter(line, delimiter, lineNumber))
    .filter(Boolean);
  const ambiguity = parsed.find((candidate) => candidate.ambiguity);
  if (ambiguity) throw httpError(400, `第 ${lineNumber} 行${ambiguity.ambiguity}`);

  const candidates = parsed
    .sort(compareAccountParseCandidates);
  if (!candidates.length) {
    const unsupportedHyphenRun = [...line.matchAll(/-+/g)].find((match) => (
      match[0].length === 5 || match[0].length > 8
    ));
    if (unsupportedHyphenRun) {
      throw httpError(400, `第 ${lineNumber} 行存在 ${unsupportedHyphenRun[0].length} 个连续短横线，无法确定是分隔符还是字段内容，请改用 | 或 Tab 分隔`);
    }
    throw httpError(400, `第 ${lineNumber} 行无法识别出独立邮箱和账号字段`);
  }
  const best = candidates[0];
  const conflicting = candidates.find((candidate) => (
    candidate.recognizedCount === best.recognizedCount
    && accountParseSignature(candidate) !== accountParseSignature(best)
  ));
  if (conflicting) {
    throw httpError(400, `第 ${lineNumber} 行存在多种可能的字段分隔方式，请改用 ---- 明确分隔`);
  }
  if (passwordContainsStructuredField(best.entry.password)) {
    throw httpError(400, `第 ${lineNumber} 行似乎混用了多种分隔符，密码中又识别到 URL 或 2FA 密钥，请统一改用 ---- 分隔`);
  }
  return best.entry;
}

function accountDelimiterCandidates(line) {
  const candidates = [
    { id: "hyphen-4", split: (value) => splitHyphenDelimitedLine(value, 4), priority: 110 },
    { id: "hyphen-3", split: (value) => splitHyphenDelimitedLine(value, 3), priority: 105 },
    { id: "hyphen-mixed", split: (value) => splitMixedHyphenDelimitedLine(value), priority: 100 },
    { id: "tab", pattern: /\t+/g, priority: 80 },
    { id: "pipe", pattern: /\|+/g, priority: 70 },
    { id: "double-colon", pattern: /:{2,}/g, priority: 65 },
    { id: "semicolon", pattern: /[;；]+/g, priority: 60 },
    { id: "comma", pattern: /[,，]+/g, priority: 55 },
    { id: "spaces", pattern: / {2,}/g, priority: 40 },
  ];
  const repeated = line.match(/([#~^*])\1+/g) || [];
  for (const delimiter of new Set(repeated)) {
    candidates.push({
      id: `repeated-${delimiter[0].codePointAt(0)}`,
      pattern: new RegExp(escapeRegExp(delimiter), "g"),
      priority: 35 + delimiter.length,
    });
  }
  return candidates;
}

function parseAccountLineWithDelimiter(line, delimiter, lineNumber) {
  const split = delimiter.split ? delimiter.split(line) : splitPreservingDelimiters(line, delimiter.pattern);
  if (split.separators.length === 0) return null;
  if (split.segments.length > 64) return null;
  const fields = split.segments.map((raw, index) => ({ raw, value: raw.trim(), index, type: "plain" }));
  if (fields.filter((field) => isEmail(field.value)).length > 1) {
    return { ambiguity: "中识别到多个完整邮箱，无法确定哪个是账号" };
  }
  const emailRange = findLongestEmailRange(split);
  if (!emailRange) return null;
  for (let index = emailRange.start; index <= emailRange.end; index += 1) fields[index].type = "email";

  const urls = fields.filter((field) => field.type === "plain" && validateMailApiUrl(field.value));
  if (urls.length > 1) return null;
  if (["comma", "semicolon"].includes(delimiter.id) && urls.some((field) => (
    adjacentPlainFieldCanExtendUrl(fields, split, field)
  ))) {
    return { ambiguity: "中的 URL 可能包含逗号或分号，请改用 ---- 分隔字段" };
  }
  for (const field of urls) field.type = "mail_api";

  const remaining = fields.filter((field) => field.type === "plain" && field.value);
  const totpCandidates = remaining.filter((field) => isTotpSecretCandidate(field.value));
  const emptyFieldPresent = fields.some((field) => !field.value);
  let totp = null;
  let totpValue = "";
  if (totpCandidates.length === 1) {
    const candidate = totpCandidates[0];
    const otherPlain = remaining.filter((field) => field !== candidate);
    const followsMailApi = urls.some((field) => field.index < candidate.index);
    if (otherPlain.length > 0 || followsMailApi || emptyFieldPresent) {
      totp = candidate;
      totp.type = "totp";
      totpValue = totp.value;
    }
  } else if (totpCandidates.length > 1) {
    const conventionalPasswordTotp = delimiter.id.startsWith("hyphen-")
      && split.separators.length === 2
      && fields.length === 3
      && emailRange.start === 0
      && emailRange.end === 0
      && urls.length === 0
      && totpCandidates.length === 2
      && totpCandidates[0].index === 1
      && totpCandidates[1].index === 2;
    if (!conventionalPasswordTotp) return null;
    // A 16-character password can also look like Base32; in email----password----2FA, the final field is 2FA.
    totp = totpCandidates[1];
    totp.type = "totp";
    totpValue = totp.value;
  }
  if (!totp && delimiter.id === "spaces") {
    const groupedTotp = findGroupedTotpCandidate(fields, split);
    if (groupedTotp) {
      const outsidePlain = remaining.filter((field) => (
        field.index < groupedTotp.start || field.index > groupedTotp.end
      ));
      if (outsidePlain.length > 0 || urls.length > 0 || emptyFieldPresent) {
        for (let index = groupedTotp.start; index <= groupedTotp.end; index += 1) fields[index].type = "totp";
        totp = fields[groupedTotp.start];
        totpValue = groupedTotp.value;
      }
    }
  }

  const passwordFields = fields.filter((field) => field.type === "plain" && field.value);
  if (passwordFields.length && !indexesAreContiguous(passwordFields.map((field) => field.index))) return null;
  const password = passwordFields.length
    ? reconstructSegmentRange(split, passwordFields[0].index, passwordFields.at(-1).index).trim()
    : "";
  if (!password && !urls.length && !totp) return null;

  const recognizedCount = 1 + urls.length + Number(Boolean(totp));
  const score = recognizedCount * 1_000
    + Number(Boolean(password)) * 100
    + delimiter.priority
    - Math.max(0, split.separators.length - 3);
  return {
    score,
    recognizedCount,
    delimiter: delimiter.id,
    entry: {
      email: emailRange.value,
      loginMode: password ? "password" : "email_otp",
      mailApiUrl: urls[0]?.value || null,
      password,
      totpSecret: totp ? normalizeTotpSecret(totpValue, lineNumber) : "",
    },
  };
}

function splitHyphenDelimitedLine(line, width) {
  return splitWithSelectedMatches(line, [...line.matchAll(/-+/g)].flatMap((match) => {
    if (match[0].length === width) return [{ index: match.index, value: match[0] }];
    if (match[0].length === width * 2) {
      return [
        { index: match.index, value: "-".repeat(width) },
        { index: match.index + width, value: "-".repeat(width) },
      ];
    }
    return [];
  }));
}

function splitMixedHyphenDelimitedLine(line) {
  return splitWithSelectedMatches(line, [...line.matchAll(/-+/g)].flatMap((match) => {
    const length = match[0].length;
    if (length === 3 || length === 4) return [{ index: match.index, value: match[0] }];
    if (length >= 6 && length <= 8) {
      const firstLength = length === 6 ? 3 : 4;
      return [
        { index: match.index, value: "-".repeat(firstLength) },
        { index: match.index + firstLength, value: "-".repeat(length - firstLength) },
      ];
    }
    return [];
  }));
}

function splitWithSelectedMatches(line, matches) {
  const segments = [];
  const separators = [];
  let cursor = 0;
  for (const match of matches) {
    segments.push(line.slice(cursor, match.index));
    separators.push(match.value);
    cursor = match.index + match.value.length;
  }
  segments.push(line.slice(cursor));
  return { segments, separators };
}

function splitPreservingDelimiters(line, pattern) {
  const segments = [];
  const separators = [];
  pattern.lastIndex = 0;
  let cursor = 0;
  for (const match of line.matchAll(pattern)) {
    segments.push(line.slice(cursor, match.index));
    separators.push(match[0]);
    cursor = match.index + match[0].length;
  }
  segments.push(line.slice(cursor));
  return { segments, separators };
}

function reconstructSegmentRange(split, start, end) {
  let result = split.segments[start];
  for (let index = start; index < end; index += 1) {
    result += split.separators[index] + split.segments[index + 1];
  }
  return result;
}

function findLongestEmailRange(split) {
  const candidates = [];
  for (let start = 0; start < split.segments.length; start += 1) {
    for (let end = start; end < split.segments.length; end += 1) {
      const value = reconstructSegmentRange(split, start, end).trim();
      const atCount = (value.match(/@/g) || []).length;
      if (atCount > 1) break;
      if (atCount === 1 && isEmail(value)) candidates.push({ start, end, value });
    }
  }
  if (!candidates.length) return null;
  const leadingCandidates = candidates.filter((candidate) => candidate.start === 0);
  const standaloneCandidates = candidates.filter((candidate) => candidate.start === candidate.end);
  // A complete segment is a stronger signal than a longer range. Otherwise a
  // dotted password can be appended to a valid email and still look like a
  // valid domain (for example, email----r7.UjRUWVVS).
  const preferred = standaloneCandidates.length ? standaloneCandidates : leadingCandidates;
  if (!preferred.length) return null;
  preferred.sort((left, right) => (
    right.value.length - left.value.length
    || (right.end - right.start) - (left.end - left.start)
    || left.start - right.start
  ));
  const best = preferred[0];
  const conflicting = preferred.find((candidate) => (
    candidate.value.length === best.value.length && candidate.value.toLowerCase() !== best.value.toLowerCase()
  ));
  return conflicting ? null : best;
}

function adjacentPlainFieldCanExtendUrl(fields, split, urlField) {
  for (const adjacentIndex of [urlField.index - 1, urlField.index + 1]) {
    const adjacent = fields[adjacentIndex];
    if (!adjacent || adjacent.type !== "plain" || !adjacent.value) continue;
    const start = Math.min(urlField.index, adjacentIndex);
    const end = Math.max(urlField.index, adjacentIndex);
    if (validateMailApiUrl(reconstructSegmentRange(split, start, end).trim())) return true;
  }
  return false;
}

function findGroupedTotpCandidate(fields, split) {
  const candidates = [];
  for (let start = 0; start < fields.length; start += 1) {
    if (fields[start].type !== "plain" || !/^[A-Z2-7=]{4,8}$/i.test(fields[start].value)) continue;
    for (let end = start + 1; end < fields.length; end += 1) {
      if (fields[end].type !== "plain" || !/^[A-Z2-7=]{4,8}$/i.test(fields[end].value)) break;
      const value = reconstructSegmentRange(split, start, end);
      if (isTotpSecretCandidate(value)) candidates.push({ start, end, value });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((left, right) => (right.end - right.start) - (left.end - left.start));
  const best = candidates[0];
  return candidates.some((candidate) => (
    candidate !== best
    && candidate.end - candidate.start === best.end - best.start
    && (candidate.start !== best.start || candidate.end !== best.end)
  )) ? null : best;
}

function isTotpSecretCandidate(value) {
  const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
  return /^[A-Z2-7]{16,128}$/.test(normalized);
}

function passwordContainsStructuredField(password) {
  const text = String(password || "");
  if (!text) return false;
  const patterns = [/-{3,4}/g, /\|+/g, /:{2,}/g, /[;；]+/g, /[,，]+/g, / {2,}/g];
  return patterns.some((pattern) => {
    const split = splitPreservingDelimiters(text, pattern);
    return split.separators.length > 0 && split.segments.some((segment) => (
      validateMailApiUrl(segment.trim()) || isTotpSecretCandidate(segment.trim())
    ));
  });
}

function indexesAreContiguous(indexes) {
  return indexes.every((value, index) => index === 0 || value === indexes[index - 1] + 1);
}

function compareAccountParseCandidates(left, right) {
  return right.score - left.score || left.delimiter.localeCompare(right.delimiter);
}

function accountParseSignature(candidate) {
  const { email, mailApiUrl, mailRequestBody, password, totpSecret } = candidate.entry;
  return JSON.stringify({ email: email.toLowerCase(), mailApiUrl, mailRequestBody, password, totpSecret });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function updateJobCredentials(job, credentials, options = {}) {
  if (credentials.preserveExistingCredentials) await reloadMissingJobCredentials(job);
  const normalized = credentials.preserveExistingCredentials
    ? normalizeLoginCredentials({
        password: job.password,
        mailApiUrl: job.mailApiUrl,
        mailRequestBody: job.mailRequestBody,
        totpSecret: job.totpSecret,
      })
    : normalizeLoginCredentials(credentials);
  const nextProxyUrl = options.hasProxyUpdate ? normalizeProxyUrl(options.proxyUrl) : job.proxyUrl;
  const changed = job.loginMode !== normalized.loginMode
    || job.mailApiUrl !== normalized.mailApiUrl
    || job.mailRequestBody !== normalized.mailRequestBody
    || job.password !== normalized.password
    || job.totpSecret !== normalized.totpSecret
    || job.proxyUrl !== nextProxyUrl;
  await saveStoredLoginCredentials(job.email, { ...normalized, proxyUrl: nextProxyUrl });
  if (!changed) return;
  stopMailPolling(job);
  job.loginMode = normalized.loginMode;
  job.mailApiUrl = normalized.mailApiUrl;
  job.mailRequestBody = normalized.mailRequestBody;
  job.password = normalized.password;
  job.totpSecret = normalized.totpSecret;
  job.hasPasswordCredential = Boolean(normalized.password);
  job.hasTotpCredential = Boolean(normalized.totpSecret);
  job.proxyUrl = nextProxyUrl;
  job.mailSeenCandidateKeys.clear();
  job.mailCandidateCounts.clear();
  job.mailStatus = job.mailApiUrl ? "baseline" : "manual";
  job.mailApiError = null;
  recordJobOperation(job, "account_update");
  appendJobLog(job, "[account] 登录方式与验证资料已按邮箱唯一键更新，敏感字段未写入日志。\n");
  if (isActive(job.status) && job.status !== "queued") {
    restartJobAfterConfigurationUpdate(job);
  } else {
    touch(job);
    await saveJobMetadata(job);
  }
}

async function updateJobProxy(job, proxyUrl) {
  if (job.proxyUrl === proxyUrl) return;
  job.proxyUrl = proxyUrl;
  await saveStoredLoginCredentials(job.email, job);
  recordJobOperation(job, "proxy_update");
  appendJobLog(job, "[proxy] 账号代理配置已更新。\n");
  if (isActive(job.status) && job.status !== "queued") {
    restartJobAfterConfigurationUpdate(job);
  } else {
    touch(job);
    await saveJobMetadata(job);
  }
}

function restartJobAfterConfigurationUpdate(job) {
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.lastError = null;
  job.mailApiError = null;
  job.smsError = null;
  job.totpSetupError = null;
  job.passwordAddError = null;
  if (!job.emailChangeRemotePending && !job.pendingNewEmail) job.emailChangeError = null;
  job.proxyRegionOverride = null;
  job.parserTail = "";
  job.currentPhone = null;
  job.phoneError = null;
  job.securityCheckRequired = false;
  job.restartRequired = false;
  job.attempt += 1;
  if (!job.sessionOnly) beginAuthorizationAutomationAttempt(job, "configuration_update");
  appendJobLog(job, "[account] 已停止使用旧配置的登录进程，并使用新配置重新排队。\n");
  enqueueJob(job, job.sessionOnly ? "session_only" : "full", job.sessionOnly ? "账号资料已更新，正在重新获取网页 Session" : "账号资料已更新，正在重新建立登录会话");
}

async function saveJobMetadata(job) {
  if (job.deleted) return;
  job.metadataWritePromise = (job.metadataWritePromise || Promise.resolve())
    .catch(() => {})
    .then(async () => {
      if (job.deleted) return;
      const metadataPath = path.join(path.dirname(job.outputPath), JOB_META_FILENAME);
      const data = {
        version: 1,
        email: job.email,
        status: job.status,
        prompt: job.prompt || null,
        last_error: job.lastError || null,
        result_saved: Boolean(job.resultSaved),
        nurture: Boolean(job.nurture),
        half_price_mode: Boolean(job.halfPriceMode),
        half_price_check_only: Boolean(job.halfPriceCheckOnly),
        auto_change_email: Boolean(job.autoChangeEmail),
        auto_change_email_tier: job.autoChangeEmailTier === "long" ? "long" : "temp",
        half_price_used: Boolean(job.halfPriceUsed),
        half_price_used_at: job.halfPriceUsedAt || null,
        share_token: job.shareToken || null,
        share_created_at: job.shareCreatedAt || null,
        share_proxy_country: normalizeProxyCountry(job.shareProxyCountry) || null,
        nurture_tags: Array.isArray(job.nurtureTags) ? job.nurtureTags : [],
        nurture_status: job.nurture ? (job.nurtureStatus || (job.sessionReady ? "alive" : "pending")) : null,
        nurture_last_keepalive_at: job.nurtureLastKeepaliveAt || null,
        nurture_next_keepalive_at: job.nurtureNextKeepaliveAt || null,
        nurture_keepalive_count: Number(job.nurtureKeepaliveCount || 0),
        nurture_last_error: job.nurtureLastError || null,
        nurture_last_auto_relogin_at: job.nurtureLastAutoReloginAt || null,
        nurture_subscription: job.nurtureSubscription || null,
        clear_other_sessions: Boolean(job.clearOtherSessions),
        other_sessions_cleared: Boolean(job.otherSessionsCleared),
        exported_at: job.exportedAt || null,
        skip_pool: Boolean(job.skipPool),
        local_batch_color: (job.skipPool || job.sessionOnly) ? normalizeLocalBatchColor(job.localBatchColor) : null,
        local_batch_id: (job.skipPool || job.sessionOnly) ? normalizeLocalBatchId(job.localBatchId) : null,
        pool_group_ids: job.poolGroupIds,
        force_priority: job.forcePriority === true,
        session_only: Boolean(job.sessionOnly),
        session_ready: Boolean(job.sessionReady),
        completed_at: job.completedAt || null,
        attempt: Number(job.attempt || 1),
        security_check_required: Boolean(job.securityCheckRequired),
        queued_mode: job.queuedMode || null,
        queued_at: job.queuedAt || null,
        created_at: job.createdAt,
        last_operation_at: job.lastOperationAt || job.createdAt,
        last_operation_type: job.lastOperationType || "initial_authorization",
        login_mode: job.loginMode || null,
        mail_api_url: job.mailApiUrl || null,
        mail_request_body: job.mailRequestBody || null,
        has_stored_credentials: Boolean(job.password || job.totpSecret),
        has_password: Boolean(job.password || job.hasPasswordCredential),
        has_totp_key: Boolean(job.totpSecret || job.hasTotpCredential),
        totp_known_enabled: Boolean(job.totpKnownEnabled || job.totpSecret || job.hasTotpCredential),
        password_add_error: job.passwordAddError || null,
        password_added_at: job.passwordAddedAt || null,
        pending_new_email: job.pendingNewEmail || null,
        pending_new_mail_api_url: job.pendingNewMailApiUrl || null,
        pending_new_mail_request_body: job.pendingNewMailRequestBody || null,
        email_change_error: job.emailChangeError || null,
        email_change_review_at: job.emailChangeReviewAt || null,
        email_change_remote_pending: Boolean(job.emailChangeRemotePending),
        email_change_from_pool: Boolean(job.emailChangeFromPool),
        email_change_source_mail_api_url: job.emailChangeSourceMailApiUrl || null,
        email_change_source_mail_request_body: job.emailChangeSourceMailRequestBody || null,
        email_renamed_from: job.emailRenamedFrom || null,
        login_checkpoint_available: Boolean(job.loginCheckpointAvailable),
        proxy_risk_retry_count: Number(job.proxyRiskRetryCount || 0),
        proxy_connection_failure_count: Number(job.proxyConnectionFailureCount || 0),
        proxy_configured: Boolean(job.proxyUrl),
        proxy_protected: Boolean(job.proxyUrl || job.activeProxyUrl || job.proxyProtected || job.proxyIp),
        proxy_ip: job.proxyIp || null,
        proxy_country: job.proxyCountry || null,
        sms_provider_id: job.smsProviderId || null,
        sms_provider_name: job.smsProviderName || null,
        sms_service_label: job.smsServiceLabel || null,
        sms_order_id: job.smsOrderId || null,
        sms_number: job.smsNumber || null,
        sms_status: job.smsStatus || null,
        last_auth_automated: Boolean(job.lastAuthAutomated),
        last_auth_automation_reason: job.lastAuthAutomationReason || null,
        last_auth_automated_at: job.lastAuthAutomatedAt || null,
        last_auth_requirements: job.lastAuthRequirements || null,
        auto_retry_paused: Boolean(job.autoRetryPaused),
        auto_repair_blocked: Boolean(job.autoRepairBlocked),
        auto_repair_blocked_reason: job.autoRepairBlockedReason || null,
        auto_repair_blocked_at: job.autoRepairBlockedAt || null,
        auto_repair_last_attempt_at: job.autoRepairLastAttemptAt || null,
        auto_repair_last_success_at: job.autoRepairLastSuccessAt || null,
        auto_repair_last_error: job.autoRepairLastError || null,
        auto_repair_pending_account_ids: job.autoRepairPendingAccountIds || [],
        auto_repair_pending_backend: job.autoRepairPendingBackend || null,
        updated_at: new Date().toISOString(),
      };
      const tempPath = `${metadataPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(tempPath, metadataPath);
    });
  return job.metadataWritePromise;
}

async function saveStoredLoginCredentials(email, credentials = {}) {
  const password = typeof credentials.password === "string" ? credentials.password : "";
  const totpSecret = credentials.totpSecret ? normalizeTotpSecret(credentials.totpSecret) : "";
  const proxyUrl = credentials.proxyUrl ? normalizeProxyUrl(credentials.proxyUrl) : "";
  if (!password && !totpSecret && !proxyUrl) {
    await deleteStoredLoginCredentials(email);
    return true;
  }
  try {
    await credentialStore.save(email, { password, totpSecret, proxyUrl });
  } catch (error) {
    if (error?.status === 501) return false;
    throw error;
  }
  return true;
}

async function loadStoredLoginCredentials(email) {
  try {
    const data = await credentialStore.load(email);
    return {
      password: typeof data.password === "string" ? data.password : "",
      totpSecret: data.totpSecret ? normalizeTotpSecret(data.totpSecret) : "",
      proxyUrl: data.proxyUrl ? normalizeProxyUrl(data.proxyUrl) : null,
    };
  } catch {
    return { password: "", totpSecret: "", proxyUrl: null };
  }
}

async function deleteStoredLoginCredentials(email) {
  await credentialStore.delete(email);
}

async function loadMailboxBaseline(job) {
  const mailbox = otpMailboxForJob(job);
  try {
    const candidates = await fetchMailboxOtpCandidates(mailbox.url, {
      request: mailbox.request,
    });
    candidates.forEach((candidate) => job.mailSeenCandidateKeys.add(candidate.key));
    job.mailStatus = "ready";
    job.mailApiError = null;
    appendJobLog(job, `[mail] 已记录收码接口中的 ${candidates.length} 个旧邮件验证码标识，等待新邮件。\n`);
  } catch (error) {
    job.mailStatus = "error";
    job.mailApiError = safeMailError(error);
    appendJobLog(job, `[mail] 首次读取收码接口失败：${job.mailApiError}\n`);
  }
  touch(job);
}

async function beginMailPolling(job) {
  const mailbox = otpMailboxForJob(job);
  if (!mailbox.url || job.mailPollRunning || job.status !== "email_otp") return;
  job.mailPollRunning = true;
  job.mailStatus = "polling";
  job.mailApiError = null;
  const pollToken = crypto.randomUUID();
  const startedAt = Date.now();
  job.mailPollToken = pollToken;
  touch(job);

  try {
    while (
      job.mailPollToken === pollToken &&
      job.status === "email_otp" &&
      job.child &&
      Date.now() - startedAt < MAIL_POLL_TIMEOUT_MS
    ) {
      try {
        const candidates = filterMailboxOtpCandidatesByRequestTime(
          await fetchMailboxOtpCandidates(mailbox.url, {
            request: mailbox.request,
          }),
          job.mailOtpRequestedAt,
        );
        if (job.mailPollToken !== pollToken || job.status !== "email_otp" || !job.child) return;
        const unseen = candidates.filter((candidate) => !job.mailSeenCandidateKeys.has(candidate.key));
        let fresh = unseen.find((candidate) => candidate.score >= 12);
        if (!fresh) {
          unseen.forEach((candidate) => {
            job.mailCandidateCounts.set(candidate.key, (job.mailCandidateCounts.get(candidate.key) || 0) + 1);
          });
          fresh = unseen.find((candidate) => (job.mailCandidateCounts.get(candidate.key) || 0) >= 2);
        }
        job.mailApiError = null;
        if (fresh) {
          job.mailSeenCandidateKeys.add(fresh.key);
          job.mailCandidateCounts.delete(fresh.key);
          job.mailStatus = "found";
          markAuthorizationRequirement(job, "emailOtp");
          markAuthorizationAutomatic(job, "emailOtp");
          job.parserTail = "";
          appendJobLog(job, "[mail] 已从收码接口自动取得新验证码并提交。\n");
          setStage(job, "working", "已自动获取邮箱验证码，正在验证");
          job.child.stdin.write(`${fresh.code}\n`);
          return;
        }
      } catch (error) {
        if (job.mailPollToken !== pollToken) return;
        job.mailStatus = "error";
        job.mailApiError = safeMailError(error);
        touch(job);
      }
      await delay(MAIL_POLL_INTERVAL_MS);
    }

    if (job.mailPollToken === pollToken && job.status === "email_otp") {
      job.mailStatus = "timeout";
      job.mailApiError = "自动收码等待超时，请手动输入或重新发送";
      job.prompt = "自动收码等待超时，请手动输入邮箱验证码";
      touch(job);
    }
  } finally {
    if (job.mailPollToken === pollToken) {
      job.mailPollRunning = false;
      job.mailPollToken = null;
      touch(job);
    }
  }
}

function stopMailPolling(job) {
  job.mailPollToken = null;
  job.mailPollRunning = false;
  if (job.mailStatus === "polling") job.mailStatus = "stopped";
}

function appendJobLog(job, text) {
  job.logs = `${job.logs}${sanitizeLog(text)}`.slice(-MAX_LOG_CHARS);
}

function safeMailError(error) {
  const message = String(error?.message || "读取收码接口失败");
  return message.replace(/https?:\/\/\S+/gi, "<已隐藏接口地址>").slice(0, 180);
}

function normalizeMailRequestConfig(value) {
  const config = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const method = String(config.method || "GET").trim().toUpperCase();
  if (!["GET", "POST"].includes(method)) throw httpError(400, "邮件接码请求方式只支持 GET 或 POST");

  const sourceHeaders = config.headers == null ? {} : config.headers;
  if (!sourceHeaders || typeof sourceHeaders !== "object" || Array.isArray(sourceHeaders)) {
    throw httpError(400, "邮件接码请求头必须是 JSON 对象");
  }
  const entries = Object.entries(sourceHeaders);
  if (entries.length > MAX_MAIL_REQUEST_HEADERS) {
    throw httpError(400, `邮件接码请求头最多配置 ${MAX_MAIL_REQUEST_HEADERS} 项`);
  }
  const headers = {};
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName || "").trim().toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) throw httpError(400, `无效的请求头名称：${rawName}`);
    if (FORBIDDEN_MAIL_REQUEST_HEADERS.has(name)) throw httpError(400, `请求头 ${rawName} 由请求库自动管理，不能手动配置`);
    if (typeof rawValue !== "string" && typeof rawValue !== "number" && typeof rawValue !== "boolean") {
      throw httpError(400, `请求头 ${rawName} 的值必须是文本或数字`);
    }
    const headerValue = String(rawValue);
    if (/\r|\n/.test(headerValue)) throw httpError(400, `请求头 ${rawName} 不能包含换行符`);
    if (Buffer.byteLength(headerValue) > 8 * 1024) throw httpError(400, `请求头 ${rawName} 的值过长`);
    headers[name] = headerValue;
  }

  const url = String(config.url || "").trim();
  if (method === "POST" && !validateMailApiUrl(url)) {
    throw httpError(400, "POST 邮件接码模式必须配置有效的 HTTP 或 HTTPS 请求 URL");
  }
  return { method, url: validateMailApiUrl(url) ? url : null, headers };
}

function mailRequestForJob(job) {
  return {
    method: mailRequestConfig.method,
    headers: mailRequestConfig.headers,
    body: mailRequestConfig.method === "POST" ? job.mailRequestBody || "" : "",
  };
}

function mailApiUrlForJob(job) {
  return mailRequestConfig.method === "POST" && validateMailApiUrl(mailRequestConfig.url)
    ? mailRequestConfig.url
    : job.mailApiUrl;
}

function otpMailboxForJob(job) {
  if (
    (job.runMode === "change_email" || job.queuedMode === "change_email")
    && !job.mailApiUrl
    && validateMailApiUrl(job.emailChangeSourceMailApiUrl)
  ) {
    return {
      url: job.emailChangeSourceMailApiUrl,
      request: {
        method: job.emailChangeSourceMailRequestBody ? "POST" : "GET",
        headers: {},
        body: job.emailChangeSourceMailRequestBody || "",
      },
    };
  }
  return {
    url: mailApiUrlForJob(job),
    request: mailRequestForJob(job),
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sortNewestFirst(a, b) {
  return b.createdAt.localeCompare(a.createdAt);
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw httpError(413, "Request body is too large");
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw httpError(400, "Invalid JSON body");
  }
}

function sendJson(res, status, data) {
  if (res.headersSent) return;
  const body = JSON.stringify(data);
  const req = res.req;
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (status === 200 && req?.method === "GET") {
    const etag = `W/"${crypto.createHash("sha1").update(body).digest("base64url")}"`;
    headers.etag = etag;
    if (req.headers?.["if-none-match"] === etag) {
      res.writeHead(304, {
        etag,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end();
      return;
    }
  }
  const rawBuf = Buffer.from(body, "utf8");
  if (rawBuf.length >= 1024 && /\bgzip\b/i.test(String(req?.headers?.["accept-encoding"] || ""))) {
    const compressed = zlib.gzipSync(rawBuf, { level: 1 });
    headers["content-encoding"] = "gzip";
    headers.vary = "accept-encoding";
    headers["content-length"] = compressed.length;
    res.writeHead(status, headers);
    res.end(compressed);
    return;
  }
  headers["content-length"] = rawBuf.length;
  res.writeHead(status, headers);
  res.end(rawBuf);
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

process.on("SIGINT", () => void shutdown().catch(reportShutdownFailure));
process.on("SIGTERM", () => void shutdown().catch(reportShutdownFailure));

async function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    shuttingDown = true;
    queueSchedulingPaused = true;
    await sessionKeepalive.stop();
    if (sub2ApiMonitorTimer) {
      clearInterval(sub2ApiMonitorTimer);
      sub2ApiMonitorTimer = null;
    }
    for (const controller of sub2ApiRequestControllers) controller.abort();
    await Promise.allSettled([
      sub2ApiMonitorPromise,
      ...sub2ApiRequestPromises,
      ...sub2ApiAutoRepairPromises,
    ].filter(Boolean));
    const activeJobs = [...jobs.values()].filter((job) => isActive(job.status));
    const childWaits = activeJobs
      .map((job) => job.child)
      .filter(Boolean)
      .map((child) => waitForChildExit(child, 3_000));
    await Promise.allSettled(activeJobs.map(async (job) => {
      if (job.smsClient?.retainsSession && job.smsClient.hasTicket?.()) {
        stopMailPolling(job);
        stopSmsPolling(job);
        job.smsClient?.cancel?.();
        job.runId = crypto.randomUUID();
        job.child?.kill("SIGTERM");
        job.child = null;
        job.runMode = null;
        job.queuedMode = null;
        job.queueRunId = null;
        job.status = job.loginCheckpointAvailable ? "resume_available" : "failed";
        job.prompt = "服务已停止，原 CDK 会话已保留；重启后可继续取号验证";
        await saveJobMetadata(job);
        return;
      }
      return cancelJob(job);
    }));
    await Promise.allSettled([
      ...childWaits,
      ...[...jobs.values()].map((job) => job.metadataWritePromise).filter(Boolean),
    ]);
    await vite.close();
    await closeHttpServer(server);
  })();
  return shutdownPromise;
}

function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once("close", finish);
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish();
    }, timeoutMs);
  });
}

function closeHttpServer(httpServer) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      httpServer.closeAllConnections?.();
      resolve();
    }, 3_000);
    httpServer.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function reportShutdownFailure(error) {
  console.error(`[shutdown] ${error.message}`);
  process.exitCode = 1;
}
