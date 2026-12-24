import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSessionKeepalive, parseSubscriptionSnapshot } from "../src/session-keepalive.mjs";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-keepalive-"));
try {
  let clock = Date.parse("2026-12-21T00:00:00.000Z");
  const now = () => clock;
  const sessionPath1 = path.join(tmpDir, "j1-session.json");
  const sessionPath2 = path.join(tmpDir, "j2-session.json");
  const sessionPath3 = path.join(tmpDir, "j3-session.json");

  await fs.writeFile(sessionPath1, JSON.stringify({
    version: 1,
    email: "n1@example.invalid",
    proxy_url: "http://user-region-JP-session-11111111:pw@as.711proxy.com:20000",
    tls_profile: "chrome146",
    cookies: [{ name: "s", value: "v", domain: "chatgpt.com", path: "/", secure: true }],
  }));
  await fs.writeFile(sessionPath2, JSON.stringify({
    version: 1,
    email: "n2@example.invalid",
    proxy_url: "http://custom:pw@1.2.3.4:8080",
    tls_profile: "chrome146",
    cookies: [{ name: "s", value: "v", domain: "chatgpt.com", path: "/", secure: true }],
  }));
  await fs.writeFile(sessionPath3, JSON.stringify({
    version: 1,
    email: "n3@example.invalid",
    proxy_url: "http://user-region-US-session-22222222:pw@global.711proxy.com:20000",
    tls_profile: "chrome146",
    cookies: [{ name: "s", value: "v", domain: "chatgpt.com", path: "/", secure: true }],
  }));

  const j1 = {
    id: "job-1",
    email: "n1@example.invalid",
    status: "completed",
    nurture: true,
    sessionOnly: true,
    sessionReady: true,
    sessionPath: sessionPath1,
    proxyUrl: null,
    proxyCountry: "JP",
    nurtureStatus: "alive",
    nurtureNextKeepaliveAt: new Date(clock - 1000).toISOString(),
    nurtureKeepaliveCount: 0,
    password: "pw",
  };
  const j2 = {
    id: "job-2",
    email: "n2@example.invalid",
    status: "completed",
    nurture: true,
    sessionOnly: true,
    sessionReady: true,
    sessionPath: sessionPath2,
    proxyUrl: "http://custom:pw@1.2.3.4:8080",
    proxyCountry: "US",
    nurtureStatus: "alive",
    nurtureNextKeepaliveAt: new Date(clock - 1000).toISOString(),
    nurtureKeepaliveCount: 0,
    password: "pw",
  };
  const j3 = {
    id: "job-3",
    email: "n3@example.invalid",
    status: "completed",
    nurture: true,
    sessionOnly: true,
    sessionReady: true,
    sessionPath: sessionPath3,
    proxyUrl: null,
    proxyCountry: "US",
    nurtureStatus: "alive",
    nurtureNextKeepaliveAt: new Date(clock + 60_000).toISOString(),
    nurtureKeepaliveCount: 1,
    password: "pw",
  };

  const jobs = new Map([[j1.id, j1], [j2.id, j2], [j3.id, j3]]);
  const probeCalls = [];
  const reloginCalls = [];
  const autoProxy = {
    isEnabled: () => true,
    getRegion: () => "JP",
    resolveProxyUrl: (region) => `http://user-region-${region}-session-99999999:pw@as.711proxy.com:20000`,
  };

  const keepalive = createSessionKeepalive({
    jobs,
    autoProxy,
    intervalMs: 60 * 60_000,
    jitterMs: 0,
    retryDelayMs: 15 * 60_000,
    concurrency: 2,
    now,
    touch: () => {},
    saveJobMetadata: async () => {},
    reloginJob: async (job) => { reloginCalls.push(job.id); },
    probeSession: async ({ expectedEmail, proxyUrl }) => {
      probeCalls.push({ expectedEmail, proxyUrl });
      // j1: original 711Proxy session fails with 502, same-region JP fallback succeeds
      if (expectedEmail === "n1@example.invalid" && proxyUrl.includes("11111111")) {
        return { ok: false, expired: false, retryable: true, status: 502, error: "CONNECT 502" };
      }
      if (expectedEmail === "n1@example.invalid" && proxyUrl.includes("region-JP-session-99999999")) {
        return { ok: true, expired: false, retryable: false, status: 200, email: expectedEmail, proxyUrl, proxyIp: "203.0.113.10", proxyCountry: "JP" };
      }
      // j2: custom proxy fails with 502 -> must NOT fall back to 711Proxy
      if (expectedEmail === "n2@example.invalid") {
        return { ok: false, expired: false, retryable: true, status: 502, error: "custom proxy 502" };
      }
      // j3: session expired -> triggers automatic relogin once per 24h
      if (expectedEmail === "n3@example.invalid") {
        return { ok: false, expired: true, retryable: false, status: 401, error: "会话已失效（HTTP 401）" };
      }
      return { ok: true, status: 200, email: expectedEmail };
    },
  });

  // 1. Tick runs j1 (711Proxy same-region fallback -> alive) and j2 (custom proxy -> NO fallback, 15m retry), skips j3 (not due)
  await keepalive.tick();
  assert.equal(j1.nurtureStatus, "alive");
  assert.equal(j1.nurtureKeepaliveCount, 1);
  assert.equal(j1.proxyIp, "203.0.113.10");
  assert.equal(j1.proxyCountry, "JP");
  assert.equal(j1.nurtureNextKeepaliveAt, new Date(clock + 60 * 60_000).toISOString());

  assert.equal(probeCalls.filter((c) => c.expectedEmail === "n2@example.invalid").length, 1, "custom proxy must not fall back to 711Proxy");
  assert.equal(j2.nurtureStatus, "alive", "transient error keeps alive status and retries in 15m");
  assert.equal(j2.nurtureNextKeepaliveAt, new Date(clock + 15 * 60_000).toISOString());
  assert.match(j2.nurtureLastError, /custom proxy 502/);

  assert.equal(probeCalls.filter((c) => c.expectedEmail === "n3@example.invalid").length, 0, "j3 is not due yet");

  // Legacy 5h schedule clamping
  const legacyNext = keepalive.clampKeepaliveAt(
    new Date(clock + 5 * 60 * 60_000).toISOString(),
    new Date(clock - 30 * 60_000).toISOString(),
  );
  assert.equal(legacyNext, new Date(clock + 30 * 60_000).toISOString());

  // 2. Advance clock so j3 becomes due -> expired -> triggers automatic password+2FA relogin once
  clock += 120_000;
  await keepalive.tick();
  assert.deepEqual(reloginCalls, ["job-3"]);
  assert.equal(j3.nurtureStatus, "relogin");
  assert.ok(j3.nurtureLastAutoReloginAt);

  // 3. Second expiry within 24h must NOT auto-relogin again -> marks expired
  j3.nurtureStatus = "alive";
  j3.nurtureNextKeepaliveAt = new Date(clock - 1000).toISOString();
  await keepalive.tick();
  assert.deepEqual(reloginCalls, ["job-3"], "must not auto-relogin twice within 24h");
  assert.equal(j3.nurtureStatus, "expired");

  // 4. Exported account continues keepalive while session is valid, and stops (no auto-relogin) once session expires
  let j4Expired = false;
  const j4 = {
    id: "job-4",
    email: "n4@example.invalid",
    status: "completed",
    nurture: true,
    sessionOnly: true,
    sessionReady: true,
    sessionPath: sessionPath3,
    proxyUrl: null,
    proxyCountry: "US",
    nurtureStatus: "alive",
    nurtureNextKeepaliveAt: new Date(clock - 1000).toISOString(),
    nurtureKeepaliveCount: 2,
    exportedAt: new Date(clock - 5000).toISOString(),
    nurtureTags: ["已导出"],
    password: "pw",
  };
  jobs.set(j4.id, j4);
  const keepaliveExported = createSessionKeepalive({
    jobs: new Map([[j4.id, j4]]),
    autoProxy,
    intervalMs: 60 * 60_000,
    jitterMs: 0,
    retryDelayMs: 15 * 60_000,
    concurrency: 2,
    now,
    touch: () => {},
    saveJobMetadata: async () => {},
    reloginJob: async (job) => { reloginCalls.push(job.id); },
    probeSession: async ({ expectedEmail }) => {
      probeCalls.push({ expectedEmail });
      if (j4Expired) return { ok: false, expired: true, retryable: false, status: 401, error: "会话已失效（HTTP 401）" };
      return { ok: true, expired: false, retryable: false, status: 200, email: expectedEmail };
    },
  });
  await keepaliveExported.tick();
  assert.equal(j4.nurtureStatus, "alive", "exported account keeps running keepalive while session is alive");
  assert.equal(j4.nurtureKeepaliveCount, 3);
  assert.equal(j4.nurtureNextKeepaliveAt, new Date(clock + 60 * 60_000).toISOString());

  j4Expired = true;
  j4.nurtureNextKeepaliveAt = new Date(clock - 1000).toISOString();
  await keepaliveExported.tick();
  assert.deepEqual(reloginCalls, ["job-3"], "exported account must not auto-relogin when expired");
  assert.equal(j4.nurtureStatus, "stopped");
  assert.equal(j4.nurtureNextKeepaliveAt, null);
  const countAfterStop = probeCalls.filter((c) => c.expectedEmail === "n4@example.invalid").length;
  await keepaliveExported.tick();
  assert.equal(probeCalls.filter((c) => c.expectedEmail === "n4@example.invalid").length, countAfterStop, "stopped exported account must not be probed again");
  // Manual keepalive click on expired/stopped account still triggers auto-relogin
  const manualRelogin = await keepaliveExported.trigger(j4);
  assert.equal(manualRelogin.reloginStarted, true);
  assert.deepEqual(reloginCalls, ["job-3", "job-4"]);
  assert.equal(j4.nurtureStatus, "relogin");
  await keepaliveExported.stop();

  // 5. Subscription snapshot parsing & refresh + billing portal
  const parsedSub = parseSubscriptionSnapshot(
    {
      accounts: {
        "acc-1": {
          account: { plan_type: "plus", structure: "personal" },
          entitlement: {
            has_active_subscription: true,
            subscription_plan: "chatgptplusplan",
            expires_at: "2027-01-18T20:41:37+00:00",
            billing_currency: "BRL",
            discount: { discount_type: "percentage", amount: 100, promo_campaign_id: "plus-1-month-free" },
          },
          last_active_subscription: { purchase_origin_platform: "chatgpt_web", will_renew: true },
        },
      },
    },
    {
      plan_type: "plus",
      is_active: true,
      active_start: "2026-12-18T14:41:37Z",
      active_until: "2027-01-18T14:41:37Z",
      price_country: "BR",
      billing_currency: "BRL",
      will_renew: true,
      is_processor_stripe: true,
      is_delinquent: false,
    },
    "2026-12-22T09:47:00.000Z",
  );
  assert.equal(parsedSub.planType, "plus");
  assert.equal(parsedSub.priceCountry, "BR");
  assert.equal(parsedSub.billingCurrency, "BRL");
  assert.equal(parsedSub.platform, "chatgpt_web");
  assert.equal(parsedSub.isStripe, true);
  assert.equal(parsedSub.promoCampaign, "plus-1-month-free");
  assert.equal(parsedSub.discountPercent, 100);
  assert.equal(parsedSub.activeUntil, "2027-01-18T14:41:37Z");

  const parsedHalfPrice = parseSubscriptionSnapshot(
    {
      accounts: {
        "acc-hp": {
          account: { plan_type: "free", structure: "personal" },
          entitlement: { has_active_subscription: false, subscription_plan: "chatgptfreeplan" },
          has_eligible_promotion: true,
          eligible_promo_campaigns: {
            plus: {
              id: "plus-1-month-50-pct-off",
              metadata: {
                discount: { percentage: 50 },
                duration: { num_periods: 1, period: "month" },
                promotion_type_label: "1-month 50% off",
                processor: "stripe",
              },
              offer_eligibility_expires_at: null,
            },
          },
        },
      },
    },
    null,
    "2026-12-24T09:10:00.000Z",
  );
  assert.equal(parsedHalfPrice.planType, "free");
  assert.equal(parsedHalfPrice.hasEligiblePromotion, true);
  assert.equal(parsedHalfPrice.isHalfPrice, true);
  assert.equal(parsedHalfPrice.eligiblePromo.id, "plus-1-month-50-pct-off");
  assert.equal(parsedHalfPrice.eligiblePromo.discountPercent, 50);
  assert.equal(parsedHalfPrice.eligiblePromo.durationPeriods, 1);

  // 7. token_revoked triggers auto-relogin; explicit ban skips auto-relogin
  const revokedJob = {
    id: "job-revoked",
    email: "revoked@example.com",
    status: "completed",
    nurture: true,
    sessionOnly: true,
    sessionReady: true,
    sessionPath: path.join(tmpDir, "revoked-session.json"),
    password: "pass",
    totpSecret: "JBSWY3DPEHPK3PXP",
    hasPasswordCredential: true,
    hasTotpCredential: true,
    nurtureStatus: "alive",
    nurtureKeepaliveCount: 1,
    nurtureLastAutoReloginAt: null,
  };
  await fs.writeFile(revokedJob.sessionPath, JSON.stringify({ version: 1, email: revokedJob.email, cookies: [{ name: "a", value: "b", domain: "chatgpt.com" }] }));
  let revokedRelogins = 0;
  const revokedKa = createSessionKeepalive({
    jobs: new Map([[revokedJob.id, revokedJob]]),
    now: () => clock,
    probeSession: async () => ({ ok: false, expired: true, banned: false, retryable: false, status: 401, error: "会话令牌已失效（token_revoked）" }),
    reloginJob: async () => { revokedRelogins += 1; },
    saveJobMetadata: async () => {},
    appendJobLog: () => {},
    touch: () => {},
  });
  const revokedRes = await revokedKa.trigger(revokedJob);
  assert.equal(revokedRes.reloginStarted, true);
  assert.equal(revokedRelogins, 1);
  assert.equal(revokedJob.nurtureStatus, "relogin");
  await revokedKa.stop();

  const bannedJob = {
    ...revokedJob,
    id: "job-banned",
    email: "banned@example.com",
    nurtureStatus: "alive",
    nurtureLastAutoReloginAt: null,
  };
  let bannedRelogins = 0;
  const bannedKa = createSessionKeepalive({
    jobs: new Map([[bannedJob.id, bannedJob]]),
    now: () => clock,
    probeSession: async () => ({ ok: false, expired: true, banned: true, retryable: false, status: 401, error: "账号已被封禁或停用" }),
    reloginJob: async () => { bannedRelogins += 1; },
    saveJobMetadata: async () => {},
    appendJobLog: () => {},
    touch: () => {},
  });
  const bannedRes = await bannedKa.trigger(bannedJob);
  assert.equal(bannedRes.status, "expired");
  assert.equal(bannedRelogins, 0);
  assert.equal(bannedJob.nurtureStatus, "expired");
  await bannedKa.stop();

  await keepalive.stop();
  console.log("PASS: session keepalive 1h schedule, exported-stop, subscription snapshot, same-region 711Proxy fallback, custom-proxy isolation and 24h auto-relogin guard");
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}
