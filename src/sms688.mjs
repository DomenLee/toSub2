import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const API_BASE = "https://cdk.sms688.cc/api/v1/manual-sms/";
const TERMINAL = new Set(["complete", "cancelled", "error"]);

export class Sms688Error extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "Sms688Error";
    this.terminal = options.terminal ?? true;
    this.retryAfterMs = options.retryAfterMs || 0;
  }
}

export function createSms688Client(options = {}) {
  const apiKey = String(options.apiKey || "").trim();
  if (!/^[\x21-\x7e]{8,512}$/.test(apiKey)) throw new Sms688Error("请配置有效的 SMS688 API Key");
  const base = new URL(options.apiBase || API_BASE);
  if (!/^https?:$/.test(base.protocol)) throw new Sms688Error("SMS688 API 地址必须使用 HTTP 或 HTTPS");
  const fetchImpl = options.fetchImpl || fetch;
  const interval = options.pollIntervalMs ?? 2_000;
  const phoneTimeout = options.phoneTimeoutMs ?? 60_000;
  const controller = new AbortController();
  const releaseKeys = new Map();

  async function request(endpoint, { method = "GET", key, generation } = {}) {
    const headers = { accept: "application/json", authorization: `Bearer ${apiKey}` };
    if (key) headers["Idempotency-Key"] = key;
    if (generation?.execution_generation != null) headers["X-Execution-Generation"] = String(generation.execution_generation);
    if (generation?.lease_generation != null) headers["X-Phone-Lease-Generation"] = String(generation.lease_generation);
    let response;
    try {
      response = await fetchImpl(new URL(endpoint, base), {
        method, headers, redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? 12_000),
      });
    } catch {
      throw new Sms688Error("SMS688 请求超时或连接中断，请核对平台租约后重试", { terminal: false });
    }
    if (response.status === 429) {
      const value = response.headers.get("retry-after");
      const seconds = Number(value);
      const retryAfterMs = value && !Number.isNaN(seconds)
        ? seconds * 1_000 : Date.parse(value || "") - Date.now();
      throw new Sms688Error("SMS688 请求限流", {
        terminal: false, retryAfterMs: Math.max(interval, retryAfterMs || 2_000),
      });
    }
    if (!response.ok) {
      const reasons = { 401: "密钥无效，请更新服务端配置", 403: "当前密钥没有接码权限",
        404: "租约不存在，请在平台核对", 409: "暂无号码或租约状态冲突，请在平台核对",
        423: "平台暂时关闭取号，请稍后重试" };
      throw new Sms688Error(`SMS688 HTTP ${response.status}：${reasons[response.status] || "接口请求失败"}`, {
        terminal: response.status < 500,
      });
    }
    try {
      const data = await response.json();
      if (!data?.lease || typeof data.lease !== "object") throw new Error();
      return data.lease;
    } catch {
      throw new Sms688Error("SMS688 返回了无效租约，请在平台核对");
    }
  }

  function leasePath(requestId) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(String(requestId || ""))) throw new Sms688Error("SMS688 租约编号无效");
    return `leases/${encodeURIComponent(requestId)}`;
  }

  function checkLease(lease, requestId) {
    if (lease.job_id !== requestId) throw new Sms688Error("SMS688 返回的租约编号不匹配");
    if (lease.needs_phone_change) throw new Sms688Error("SMS688 号码需要恢复处理，请先在平台核对原租约");
    if (TERMINAL.has(lease.status)) throw new Sms688Error(`SMS688 租约已结束（${lease.status}），请在平台核对`);
  }

  async function release(requestId) {
    const endpoint = leasePath(requestId);
    let lease = await request(endpoint);
    if (lease.job_id !== requestId) throw new Sms688Error("SMS688 返回的租约编号不匹配");
    if (TERMINAL.has(lease.status) || lease.status === "code_received") return true;
    if (!lease.can_release) throw new Sms688Error("SMS688 当前租约尚不可释放，请在平台查看回执");
    if (!releaseKeys.has(requestId)) releaseKeys.set(requestId, crypto.randomUUID());
    await request(`${endpoint}/release`, { method: "POST", key: releaseKeys.get(requestId), generation: lease });
    const deadline = Date.now() + phoneTimeout;
    while (Date.now() < deadline) {
      lease = await request(endpoint);
      if (lease.job_id !== requestId) throw new Sms688Error("SMS688 返回的租约编号不匹配");
      if (TERMINAL.has(lease.status) || lease.status === "code_received") return true;
      await delay(interval);
    }
    throw new Sms688Error("SMS688 释放请求已受理但未确认，请在平台检查租约");
  }

  return {
    cancel: () => controller.abort(),
    release,
    async getNumber() {
      const key = crypto.randomUUID();
      const deadline = Date.now() + phoneTimeout;
      let requestId;
      try {
        // Network retries reuse one creation key; a 202 response is not a ready number.
        let lease;
        for (let attempt = 0; ; attempt++) {
          try {
            lease = await request("leases", { method: "POST", key });
            break;
          } catch (error) {
            if (error.terminal || attempt >= 2 || Date.now() + error.retryAfterMs >= deadline) throw error;
            await delay(error.retryAfterMs || interval, undefined, { signal: controller.signal });
          }
        }
        requestId = lease.job_id;
        const endpoint = leasePath(requestId);
        while (Date.now() < deadline) {
          controller.signal.throwIfAborted();
          checkLease(lease, requestId);
          if (lease.phone_ready === true && lease.phone) {
            let number = String(lease.phone).trim().replace(/[\s()-]/g, "");
            if (number.startsWith("00")) number = `+${number.slice(2)}`;
            else if (!number.startsWith("+")) number = `+${number}`;
            if (!/^\+[1-9]\d{6,14}$/.test(number)) throw new Sms688Error("SMS688 返回的手机号格式无效");
            if (lease.sms_code || lease.status === "code_received") throw new Sms688Error("SMS688 新租约已存在验证码，请在平台核对");
            return { requestId, number };
          }
          await delay(interval, undefined, { signal: controller.signal });
          try {
            lease = await request(endpoint);
          } catch (error) {
            if (error.terminal || Date.now() + error.retryAfterMs >= deadline) throw error;
            await delay(error.retryAfterMs || interval, undefined, { signal: controller.signal });
          }
        }
        throw new Sms688Error("SMS688 等待号码超过 60 秒，请在平台核对租约");
      } catch (error) {
        let cleanup = "";
        if (requestId) {
          try { await release(requestId); }
          catch { cleanup = "；号码释放未确认，请在 SMS688 检查租约"; }
        }
        const message = error instanceof Sms688Error ? error.message : "SMS688 自动取号已取消";
        throw new Sms688Error(message + cleanup);
      }
    },
    async getSms(requestId) {
      const lease = await request(leasePath(requestId));
      checkLease(lease, requestId);
      if (!lease.sms_code) return { status: "waiting" };
      if (lease.status !== "code_received" || !/^\d{6}$/.test(String(lease.sms_code))) {
        throw new Sms688Error("SMS688 返回的验证码状态或格式无效");
      }
      return { status: "received", code: String(lease.sms_code) };
    },
  };
}
