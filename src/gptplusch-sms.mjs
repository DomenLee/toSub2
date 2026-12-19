import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const API_BASE = "https://api.gptplusch.store/api/sms/";
const SESSION_AAD = Buffer.from("tosub2.gptplusch-sms-session.v1");
const ENDED = new Set(["CANCELLED", "EXPIRED", "FAILED"]);
const ERRORS = {
  REDEEM_CODE_NOT_FOUND: "CDK 不存在，请检查输入",
  REDEEM_CODE_USED: "CDK 已使用，请更换 CDK 或联系平台客服核对",
  REDEEM_CODE_EXPIRED: "CDK 已过期，请更换 CDK",
  SMS_CARD_REJECTED: "CDK 未通过验证，请检查输入",
  SMS_CARD_TYPE: "请使用 OpenAI 短效接码 CDK",
  NOT_SMS_ACCESS_CODE: "请使用短效接码 CDK",
  SMS_SESSION_INVALID: "接码票据已失效，请到平台核对本次取号",
  SMS_NO_AVAILABLE_NUMBERS: "暂无可用号码，请到平台核对后重试",
  SMS_RESULT_UNKNOWN: "本次取号或操作结果未确认，请到平台核对，勿重复提交 CDK",
  SMS_UNAVAILABLE: "接码服务暂时繁忙，请先到平台核对本次状态，勿重复提交 CDK",
  SMS_STATE_CHANGED: "接码状态已更新，请重新查询后重试换号",
  SMS_NUMBER_CHANGED: "原号码已变化，请到平台核对",
  SMS_SWITCH_UNAVAILABLE: "当前不支持换号或换号次数已用尽，请到平台核对",
  SMS_BUSY: "此 CDK 正在处理中，请到平台核对，勿重复提交",
};

export class GptpluschSmsError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "GptpluschSmsError";
    this.terminal = options.terminal ?? true;
    this.retryAfterMs = options.retryAfterMs || 0;
    this.code = options.code || "";
    this.canSwitch = options.canSwitch === true;
    this.recoverSwitch = options.recoverSwitch === true;
  }
}

export function normalizeGptpluschCdk(value) {
  const code = String(value || "").trim();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(code)) throw new GptpluschSmsError("请输入有效的短效接码 CDK");
  return /^CS-/i.test(code) ? code.toUpperCase() : code;
}

// Keep only a digest. An uncertain redeem must not be replayed after a restart.
export async function claimGptpluschCdk(directory, code) {
  const digest = crypto.createHash("sha256").update(normalizeGptpluschCdk(code)).digest("hex");
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(directory, `${digest}.json`), JSON.stringify({ submittedAt: new Date().toISOString() }), {
      flag: "wx", mode: 0o600,
    });
  } catch (error) {
    throw new GptpluschSmsError(error.code === "EEXIST"
      ? "此 CDK 已提交过，请核对原账号及平台接码状态，或使用新的 CDK"
      : "保存 CDK 使用记录失败，尚未兑换，请检查数据目录后重试");
  }
}

async function resolveSessionEncryptionKey(rootDirectory, createIfMissing = false) {
  const keyPath = process.env.CREDENTIAL_KEY_FILE || "/run/secrets/credential-key";
  try {
    const key = Buffer.from((await fs.readFile(keyPath, "utf8")).trim(), "hex");
    if (key.length === 32) return key;
  } catch {}
  if (!rootDirectory) return null;
  const fallbackKeyPath = path.join(rootDirectory, ".sms-session.key");
  try {
    const key = Buffer.from((await fs.readFile(fallbackKeyPath, "utf8")).trim(), "hex");
    if (key.length === 32) return key;
  } catch (error) {
    if (!createIfMissing || error?.code !== "ENOENT") return null;
  }
  if (!createIfMissing) return null;
  await fs.mkdir(rootDirectory, { recursive: true, mode: 0o700 });
  const generated = crypto.randomBytes(32);
  try {
    await fs.writeFile(fallbackKeyPath, `${generated.toString("hex")}\n`, { flag: "wx", mode: 0o600 });
    return generated;
  } catch (error) {
    if (error?.code === "EEXIST") {
      const key = Buffer.from((await fs.readFile(fallbackKeyPath, "utf8")).trim(), "hex");
      return key.length === 32 ? key : null;
    }
    return null;
  }
}

export async function saveGptpluschSession(filePath, rootDirectory, session) {
  if (!filePath || !session?.ticket) return;
  const key = await resolveSessionEncryptionKey(rootDirectory, true);
  if (!key) return;
  const payload = JSON.stringify({
    version: 1,
    ticket: String(session.ticket),
    direct: Boolean(session.direct),
    openaiCdk: Boolean(session.openaiCdk),
    number: typeof session.number === "string" ? session.number : "",
    attempt: Number.isSafeInteger(session.attempt) ? session.attempt : null,
    remainingSwitches: Number.isSafeInteger(session.remainingSwitches) && session.remainingSwitches >= 0 ? session.remainingSwitches : null,
    numberAcquiredAt: Number.isSafeInteger(session.numberAcquiredAt) && session.numberAcquiredAt > 0 ? session.numberAcquiredAt : null,
    received: Boolean(session.received),
    switchCount: Number.isSafeInteger(session.switchCount) && session.switchCount >= 0 ? session.switchCount : 0,
    updatedAt: new Date().toISOString(),
  });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(SESSION_AAD);
  const data = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${crypto.randomUUID()}`;
  await fs.writeFile(temporary, JSON.stringify({
    version: 1,
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    data: data.toString("base64"),
  }), { mode: 0o600 });
  await fs.rename(temporary, filePath);
}

export async function loadGptpluschSession(filePath, rootDirectory) {
  if (!filePath) return null;
  let encrypted;
  try { encrypted = JSON.parse(await fs.readFile(filePath, "utf8")); }
  catch { return null; }
  if (encrypted?.version !== 1 || !encrypted.iv || !encrypted.tag || !encrypted.data) return null;
  const key = await resolveSessionEncryptionKey(rootDirectory, false);
  if (!key) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(encrypted.iv, "hex"));
    decipher.setAAD(SESSION_AAD);
    decipher.setAuthTag(Buffer.from(encrypted.tag, "hex"));
    const parsed = JSON.parse(Buffer.concat([
      decipher.update(Buffer.from(encrypted.data, "base64")),
      decipher.final(),
    ]).toString("utf8"));
    if (parsed?.version !== 1 || typeof parsed.ticket !== "string" || !parsed.ticket || parsed.ticket.length > 16384) return null;
    return {
      ticket: parsed.ticket,
      direct: Boolean(parsed.direct),
      openaiCdk: Boolean(parsed.openaiCdk),
      number: typeof parsed.number === "string" ? parsed.number : "",
      attempt: Number.isSafeInteger(parsed.attempt) ? parsed.attempt : null,
      remainingSwitches: Number.isSafeInteger(parsed.remainingSwitches) && parsed.remainingSwitches >= 0 ? parsed.remainingSwitches : null,
      numberAcquiredAt: Number.isSafeInteger(parsed.numberAcquiredAt) && parsed.numberAcquiredAt > 0 ? parsed.numberAcquiredAt : null,
      received: Boolean(parsed.received),
      switchCount: Number.isSafeInteger(parsed.switchCount) && parsed.switchCount >= 0 ? parsed.switchCount : 0,
    };
  } catch {
    return null;
  }
}

export async function deleteGptpluschSession(filePath) {
  if (!filePath) return;
  await fs.rm(filePath, { force: true }).catch(() => {});
}

export function createGptpluschSmsClient(options = {}) {
  const restored = options.restoredSession?.ticket ? options.restoredSession : null;
  const cdk = restored ? "" : normalizeGptpluschCdk(options.cdk);
  const base = new URL(options.apiBase || API_BASE);
  if (!/^https?:$/.test(base.protocol)) throw new GptpluschSmsError("API 地址必须使用 HTTP 或 HTTPS");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const fetchImpl = options.fetchImpl || fetch;
  const interval = options.pollIntervalMs ?? 5_000;
  const phoneTimeout = options.phoneTimeoutMs ?? 60_000;
  const controller = new AbortController();
  const requestId = `gptplusch-${crypto.randomUUID()}`;
  let ticket = restored ? String(restored.ticket) : "";
  let direct = restored ? Boolean(restored.direct) : /^CS-/i.test(cdk);
  const openaiCdk = restored ? Boolean(restored.openaiCdk) : /^openai/i.test(cdk);
  let number = restored && typeof restored.number === "string" ? restored.number : "";
  let attempt = restored && Number.isSafeInteger(restored.attempt) ? restored.attempt : null;
  let remainingSwitches = restored && Number.isSafeInteger(restored.remainingSwitches) && restored.remainingSwitches >= 0 ? restored.remainingSwitches : null;
  let numberAcquiredAt = restored && Number.isSafeInteger(restored.numberAcquiredAt) && restored.numberAcquiredAt > 0 ? restored.numberAcquiredAt : 0;
  let started = Boolean(restored);
  let finished = false;
  let retryAt = 0;
  let switchPending = null;
  let switching = false;
  const stockInterval = options.stockIntervalMs ?? 30_000;
  const directSwitchCooldownMs = Number.isFinite(Number(options.directSwitchCooldownMs)) && Number(options.directSwitchCooldownMs) > 0
    ? Number(options.directSwitchCooldownMs)
    : 0;
  const now = options.now || (() => Date.now());
  const pause = options.sleep || ((ms) => delay(ms, undefined, { signal: controller.signal }));
  let received = restored ? Boolean(restored.received) : false;
  let switchCount = restored && Number.isSafeInteger(restored.switchCount) && restored.switchCount >= 0 ? restored.switchCount : 0;

  function syncState(state) {
    if (state && typeof state === "object" && !state.queryFailed
      && Number.isSafeInteger(state.remainingSwitches) && state.remainingSwitches >= 0) {
      remainingSwitches = state.remainingSwitches;
    }
    options.onStateChange?.({ direct, attempt, remainingSwitches, switchCount });
  }

  async function persistSession() {
    if (!ticket || finished) return;
    await options.onSessionChange?.({ ticket, direct, openaiCdk, number, attempt, remainingSwitches, numberAcquiredAt, received, switchCount });
  }

  async function clearPersistedSession() {
    await options.onSessionClear?.();
  }
  const retryable = error => error instanceof GptpluschSmsError && (!error.terminal
    || ["SMS_NO_AVAILABLE_NUMBERS", "SMS_BUSY", "REDEEM_CODE_LOCKED", "REDEEM_RATE_LIMITED", "SMS_RESULT_UNKNOWN"].includes(error.code));

  function markReceived(state) {
    if (!state.queryFailed && (state.code || state.status === "CODE_RECEIVED") && !received) {
      received = true;
      options.onReceived?.();
    }
  }

  async function retryWait(error) {
    controller.signal.throwIfAborted();
    const isCooldown = error?.code === "SMS_SWITCH_COOLDOWN";
    const ms = isCooldown ? Math.max(1, error?.retryAfterMs || 0) : Math.max(30_000, error?.retryAfterMs || 0);
    const reason = error?.code === "SMS_NO_AVAILABLE_NUMBERS"
      ? "stock"
      : isCooldown
        ? "switch_cooldown"
        : "retry";
    options.onRetry?.({ nextRetryAt: now() + ms, reason });
    await pause(ms);
    controller.signal.throwIfAborted();
    retryAt = 0;
    options.onRetry?.({ nextRetryAt: null, reason });
  }

  async function readSession({ ignoreReceived = false } = {}) {
    for (;;) {
      controller.signal.throwIfAborted();
      try {
        const state = await request("status");
        controller.signal.throwIfAborted();
        if (state.queryFailed || state.status === "UNKNOWN") throw new GptpluschSmsError("状态待确认", { terminal: false });
        if (!ignoreReceived) markReceived(state);
        return state;
      } catch (error) {
        if (!retryable(error)) throw error;
        await retryWait(error);
      }
    }
  }

  async function useNumber(state, previous = "", { ignoreReceived = false, isSwitch = false } = {}) {
    markReceived(state);
    if (received) {
      throw new GptpluschSmsError(ignoreReceived
        ? "该卡已收到短信且平台未分配新号码，无法继续用原 CDK 换号，请更换 CDK"
        : "该卡已收到短信，请核对验证码，原会话已保留");
    }
    if (state.status !== "WAITING_SMS" || !/^\+[1-9]\d{6,14}$/.test(state.phone)) {
      if (options.keepSession && direct && !state.code && ENDED.has(state.status)) {
        throw new GptpluschSmsError("CS 卡未取到可用号码且会话已结束", { terminal: true, code: "SMS_NO_NUMBER_SCRAPPED" });
      }
      if (options.keepSession && direct && !state.code && state.status === "WAITING_SMS" && !/^\+[1-9]\d{6,14}$/.test(state.phone)) {
        throw new GptpluschSmsError("CS 卡未取到有效号码", { terminal: true, code: "SMS_NO_NUMBER_SCRAPPED" });
      }
      throw new GptpluschSmsError("号码尚未就绪，请核对平台状态，原会话已保留");
    }
    if (previous && state.phone === previous) throw new GptpluschSmsError("平台仍返回原号码，正在等待新号码", { terminal: false });
    if (direct && (!Number.isSafeInteger(state.attempt) || state.attempt < 1)) throw new GptpluschSmsError("接码轮次无效，请核对平台状态");
    number = state.phone;
    attempt = state.attempt ?? null;
    numberAcquiredAt = now();
    if (isSwitch) switchCount += 1;
    syncState(state);
    await persistSession();
    return { requestId, number };
  }

  // Ordinary-card start is guarded by a fresh status in the API adapter. After an
  // uncertain response, reconcile the same ticket before deciding to start again.
  async function allocateSession(previous = "", allowStartFromAny = false, { isSwitch = false } = {}) {
    for (;;) {
      let state = await readSession({ ignoreReceived: allowStartFromAny });
      if (state.status === "CANCEL_PENDING") { await retryWait(); continue; }
      const canStart = ["READY", "CANCELLED"].includes(state.status)
        || (allowStartFromAny && ["EXPIRED", "FAILED", "CODE_RECEIVED"].includes(state.status));
      if (!direct && (!state.code || allowStartFromAny) && canStart) {
        try { state = await request("start"); }
        catch (error) {
          if (!retryable(error)) throw error;
          await retryWait(error);
          continue;
        }
      }
      controller.signal.throwIfAborted();
      if (state.queryFailed || ["UNKNOWN", "CANCEL_PENDING"].includes(state.status) || (!direct && ["READY", "CANCELLED"].includes(state.status))) { await retryWait(); continue; }
      try { return await useNumber(state, previous, { ignoreReceived: allowStartFromAny, isSwitch }); }
      catch (error) { if (!retryable(error)) throw error; await retryWait(error); }
    }
  }

  async function retainedNumber() {
    controller.signal.throwIfAborted();
    await options.claim?.(cdk);
    while (!ticket) {
      controller.signal.throwIfAborted();
      let redeemed;
      try { redeemed = await request("redeem"); }
      catch (error) {
        // CS redemption allocates a paid number. Without a returned ticket there
        // is no read-only recovery endpoint; do not manufacture idempotency.
        if (!retryable(error) || (direct && !["SMS_NO_AVAILABLE_NUMBERS", "REDEEM_RATE_LIMITED", "SMS_BUSY"].includes(error.code))) throw error;
        await retryWait(error);
        continue;
      }
      if (typeof redeemed.ticket !== "string" || !redeemed.ticket || redeemed.ticket.length > 16384) {
        throw new GptpluschSmsError("兑换未返回有效票据，请到平台核对，原卡已保留");
      }
      ticket = redeemed.ticket;
      direct = direct || redeemed.mode === "direct";
      controller.signal.throwIfAborted();
      if (redeemed.business !== "OpenAI") throw new GptpluschSmsError("此 CDK 不是 OpenAI 业务，请核对原卡");
      await persistSession();
    }
    return allocateSession();
  }

  async function switchOrdinary(id, switchOptions = {}) {
    if (id !== requestId || !ticket || finished || switching) throw new GptpluschSmsError("当前正在换号或未取得号码");
    switching = true;
    const previous = number;
    const ignoreReceived = Boolean(switchOptions.ignoreReceived);
    if (ignoreReceived) received = false;
    try {
      for (;;) {
        const state = await readSession({ ignoreReceived });
        if (state.phone && previous && state.phone !== previous && !ignoreReceived) throw new GptpluschSmsError("平台号码已变化，原会话已保留，请核对");
        if (received && !ignoreReceived) {
          if (state.phone === previous && state.status === "CODE_RECEIVED" && /^\d{6}$/.test(state.code)) return { requestId, number, received: true, code: state.code };
          throw new GptpluschSmsError("该卡已收到短信，请核对原号码和验证码");
        }
        if (["READY", "CANCELLED"].includes(state.status) || (ignoreReceived && ["EXPIRED", "FAILED", "CODE_RECEIVED"].includes(state.status))) {
          if (ignoreReceived) received = false;
          return await allocateSession(previous, ignoreReceived, { isSwitch: true });
        }
        if (state.status === "CANCEL_PENDING") { await retryWait(); continue; }
        if (state.status !== "WAITING_SMS") throw new GptpluschSmsError(`平台状态为 ${state.status}，原会话已保留，请核对是否允许继续取号`);
        try {
          const canceled = await request("cancel");
          if (!ignoreReceived) markReceived(canceled);
        } catch (error) { if (!retryable(error)) throw error; }
        // Confirm release before getting another number with the SAME ticket.
        const current = await readSession({ ignoreReceived });
        if (["CANCELLED", "READY", "EXPIRED", "FAILED", "CODE_RECEIVED"].includes(current.status)) {
          if (current.status === "CODE_RECEIVED" && !ignoreReceived) {
            if (current.phone !== previous || !/^\d{6}$/.test(current.code)) throw new GptpluschSmsError("收到短信但号码或验证码不匹配，请核对原卡");
            return { requestId, number, received: true, code: current.code };
          }
          if (ignoreReceived) received = false;
          return await allocateSession(previous, ignoreReceived, { isSwitch: true });
        }
        await retryWait();
      }
    } finally { switching = false; }
  }

  async function request(action, extra = {}, cleanup = false) {
    if (!cleanup) controller.signal.throwIfAborted();
    if (retryAt > Date.now()) await pause(retryAt - Date.now());
    let response;
    let data;
    try {
      response = await fetchImpl(new URL(action, base), {
        method: "POST", redirect: "error", signal: cleanup || action !== "status" ? AbortSignal.timeout(options.timeoutMs ?? 35_000)
          : AbortSignal.any([controller.signal, AbortSignal.timeout(options.timeoutMs ?? 35_000)]),
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(action === "redeem" ? { code: cdk } : { ticket, ...extra }),
      });
    } catch {
      throw new GptpluschSmsError(action === "status"
        ? "查询短信连接中断，请稍后查询"
        : "本次取号或释放结果未确认，请到平台核对，勿重复提交 CDK", { terminal: false });
    }
    try { data = await response.json(); }
    catch {
      if (response.ok) throw new GptpluschSmsError("接口返回格式无效，请到平台核对本次操作", { terminal: false });
      data = {};
    }
    const trace = [data?.requestId, response.headers.get("x-request-id")].find(value =>
      typeof value === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value));
    const reference = trace ? `（排查编号：${trace}）` : "";
    if (response.status === 429) {
      const header = response.headers.get("retry-after");
      const seconds = Number(header || data?.retryAfter);
      const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : Date.parse(header || "") - Date.now();
      const retryAfterMs = Math.max(interval, Number.isFinite(wait) && wait > 0 ? wait : 30_000);
      retryAt = Date.now() + retryAfterMs;
      throw new GptpluschSmsError(`请求频繁，请按平台等待时间后重试${reference}`, {
        terminal: false, retryAfterMs, code: "REDEEM_RATE_LIMITED",
      });
    }
    if (!response.ok) {
      if (data?.code === "SMS_NO_AVAILABLE_NUMBERS" && (data.ticket || data.phone || data.activation)) data.code = "SMS_RESULT_UNKNOWN";
      const message = typeof data?.code === "string" && Object.hasOwn(ERRORS, data.code) ? ERRORS[data.code]
        : action === "status" ? `查询接码状态失败（HTTP ${response.status}），请稍后查询或到平台核对`
          : `本次操作结果未确认（HTTP ${response.status}），请到平台核对，勿重复提交 CDK`;
      throw new GptpluschSmsError(`${message}${reference}`, {
        terminal: response.status < 500 && data?.code !== "SMS_RESULT_UNKNOWN",
        code: typeof data?.code === "string" ? data.code : "",
      });
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new GptpluschSmsError("接口返回格式无效，请到平台核对");
    return data;
  }

  async function allocate(action) {
    let waitingStock = false;
    for (;;) {
      controller.signal.throwIfAborted();
      try { return await request(action); }
      catch (error) {
        if (error.code !== "SMS_NO_AVAILABLE_NUMBERS" && !(waitingStock && error.code === "REDEEM_RATE_LIMITED")) throw error;
        waitingStock = true;
        const wait = Math.max(stockInterval, error.retryAfterMs || 0);
        options.onStockWait?.(Date.now() + wait);
        await pause(wait);
        controller.signal.throwIfAborted();
        options.onStockWait?.(null);
      }
    }
  }

  function switchable(state) {
    return direct && ["WAITING_SMS", "FAILED"].includes(state.status) && !state.queryFailed && state.canSwitch === true && !state.code && state.phone === number
      && state.attempt === attempt && Number.isSafeInteger(state.remainingSwitches) && state.remainingSwitches > 0;
  }

  function check(state) {
    if (!state || state.queryFailed || state.status === "UNKNOWN") {
      throw new GptpluschSmsError("号码状态尚未确认，请稍后查询", { terminal: false });
    }
    if (ENDED.has(state.status) || state.status === "CANCEL_PENDING") {
      if (options.keepSession && !direct && state.status === "CANCELLED" && !state.code) {
        throw new GptpluschSmsError("本轮号码已释放，使用原 CDK 继续取号", { canSwitch: true, code: "SMS_TIMEOUT" });
      }
      if (state.status === "FAILED" && switchable(state)) {
        throw new GptpluschSmsError("本轮收码已超时，可使用原 CDK 换号继续", { canSwitch: true, code: "SMS_TIMEOUT" });
      }
      if (options.keepSession && direct && ENDED.has(state.status) && !state.code
        && Number.isSafeInteger(state.remainingSwitches) && state.remainingSwitches <= 0) {
        throw new GptpluschSmsError("CS 卡换号次数已用尽且未收到验证码", { code: "SMS_SWITCH_UNAVAILABLE" });
      }
      throw new GptpluschSmsError(`本轮接码已结束或正在释放（${state.status}），请到平台核对后使用新的 CDK`);
    }
    if (!["READY", "WAITING_SMS", "CODE_RECEIVED"].includes(state.status)) throw new GptpluschSmsError("号码状态无效，请到平台核对");
    if (number && (state.phone !== number || (direct && state.attempt !== attempt))) {
      throw new GptpluschSmsError("号码或接码轮次已变化，已停止提交，请到平台核对原号码");
    }
  }

  async function readUntil(deadline) {
    while (Date.now() < deadline) {
      controller.signal.throwIfAborted();
      try {
        const state = await request("status");
        controller.signal.throwIfAborted();
        check(state);
        return state;
      } catch (error) {
        if (error.terminal) throw error;
        const wait = Math.max(interval, error.retryAfterMs || 0);
        if (Date.now() + wait >= deadline) throw error;
        await delay(wait, undefined, { signal: controller.signal });
      }
    }
    throw new GptpluschSmsError("等待号码超时，请到平台核对本次取号");
  }

  async function release(id) {
    if (id !== requestId) throw new GptpluschSmsError("本次接码编号不匹配");
    if (!ticket || finished) return true;
    const state = await request("status", {}, true);
    if (state.queryFailed || state.status === "UNKNOWN") throw new GptpluschSmsError("号码释放未确认，请到平台核对");
    if (state.code || state.status === "CODE_RECEIVED" || ENDED.has(state.status) || state.status === "READY") return true;
    if (direct) throw new GptpluschSmsError("本地接码已停止；CS 卡不支持单独释放，请到平台查看号码状态");
    if (number && state.phone !== number) throw new GptpluschSmsError("号码已变化，已停止释放，请到平台核对");
    if (state.status !== "WAITING_SMS") throw new GptpluschSmsError("号码释放未确认，请到平台核对");
    // Submit cancellation once. A pending response does not mean it was released.
    const result = await request("cancel", {}, true);
    if (!result.queryFailed && (result.status === "CANCELLED" || result.status === "CODE_RECEIVED")) return true;
    throw new GptpluschSmsError("号码释放尚未确认，请到平台查看处理结果");
  }

  const client = {
    retainsSession: options.keepSession === true,
    cancel: () => controller.abort(),
    release,
    complete: async () => { finished = true; await clearPersistedSession(); return true; },
    getOrderId: () => requestId,
    hasTicket: () => Boolean(ticket && !finished && !controller.signal.aborted),
    getSwitchCount: () => switchCount,
    getAttempt: () => attempt,
    getRemainingSwitches: () => remainingSwitches,
    isOpenaiCdk: () => openaiCdk && !direct,
    isDirectCdk: () => direct,
    getCdk: () => cdk,
    async switchNumber(id, switchOptions = {}) {
      if (id !== requestId || !ticket || !number || !direct || finished || switching) throw new GptpluschSmsError("当前不支持换号或正在换号，请刷新状态");
      const ignoreReceived = Boolean(switchOptions.ignoreReceived);
      switching = true;
      try {
        controller.signal.throwIfAborted();
        if (!switchPending) {
          const current = await request("status");
          if (options.keepSession && (current.queryFailed || current.status === "UNKNOWN")) {
            throw new GptpluschSmsError("换号前状态待确认，原会话已保留", { terminal: false });
          }
          if (current.phone !== number || current.attempt !== attempt) throw new GptpluschSmsError("号码或接码轮次已变化，请到平台核对");
          syncState(current);
          if (!ignoreReceived && !current.queryFailed && current.status === "CODE_RECEIVED" && /^\d{6}$/.test(current.code)) {
            markReceived(current);
            return { requestId, number, received: true, code: current.code };
          }
          const exhausted = options.keepSession && !current.queryFailed && !current.code
            && Number.isSafeInteger(current.remainingSwitches) && current.remainingSwitches <= 0
            && (ignoreReceived || ["WAITING_SMS", "FAILED", "EXPIRED", "CANCELLED"].includes(current.status));
          if (exhausted) {
            throw new GptpluschSmsError("CS 卡换号次数已用尽", { terminal: true, code: "SMS_SWITCH_UNAVAILABLE" });
          }
          if (ignoreReceived && options.keepSession && !current.queryFailed
            && Number.isSafeInteger(current.remainingSwitches) && current.remainingSwitches <= 0) {
            throw new GptpluschSmsError("CS 卡换号次数已用尽", { terminal: true, code: "SMS_SWITCH_UNAVAILABLE" });
          }
          if (options.keepSession && directSwitchCooldownMs > 0 && numberAcquiredAt > 0
            && (ignoreReceived || ["WAITING_SMS", "FAILED", "UNKNOWN"].includes(current.status))) {
            const remainingCooldownMs = (numberAcquiredAt + directSwitchCooldownMs) - now();
            if (remainingCooldownMs > 0) {
              throw new GptpluschSmsError("换号冷却中，等待冷却结束后自动换号", {
                terminal: false,
                retryAfterMs: remainingCooldownMs,
                code: "SMS_SWITCH_COOLDOWN",
              });
            }
          }
          if (!ignoreReceived && !switchable(current)) {
            const pending = options.keepSession && !current.code && ["WAITING_SMS", "FAILED", "UNKNOWN"].includes(current.status)
              && (current.queryFailed || (Number.isSafeInteger(current.remainingSwitches) && current.remainingSwitches > 0));
            throw new GptpluschSmsError("当前尚不能换号，原会话已保留", { terminal: !pending });
          }
          switchPending = { expectedPhone: number, expectedAttempt: attempt };
          try { await request("switch", switchPending); }
          catch (error) {
            if (["SMS_STATE_CHANGED", "SMS_NUMBER_CHANGED", "SMS_SWITCH_UNAVAILABLE", "REDEEM_RATE_LIMITED"].includes(error.code)
              || (error.terminal && !retryable(error))) {
              switchPending = null;
              throw error;
            }
            // An uncertain switch is reconciled by status only, never replayed.
          }
        }
        const state = await request("status");
        controller.signal.throwIfAborted();
        if (options.keepSession && !state.queryFailed && !state.code && ENDED.has(state.status)
          && Number.isSafeInteger(state.remainingSwitches) && state.remainingSwitches <= 0) {
          switchPending = null;
          syncState(state);
          throw new GptpluschSmsError("CS 卡换号次数已用尽且未取到新号码", { terminal: true, code: "SMS_SWITCH_UNAVAILABLE" });
        }
        if (state.queryFailed || state.status !== "WAITING_SMS" || state.code || !/^\+[1-9]\d{6,14}$/.test(state.phone)
          || state.phone === switchPending.expectedPhone || state.attempt !== switchPending.expectedAttempt + 1) {
          throw new GptpluschSmsError("换号结果尚未确认，请查询换号结果，勿重复换号");
        }
        number = state.phone;
        attempt = state.attempt;
        numberAcquiredAt = now();
        switchPending = null;
        switchCount += 1;
        syncState(state);
        await persistSession();
        return { requestId, number };
      } catch (error) {
        throw new GptpluschSmsError(error instanceof GptpluschSmsError ? error.message.replace(/^gptplusch：/, "") : "换号已停止，请到平台核对", {
          terminal: error.terminal,
          retryAfterMs: error.retryAfterMs || 0,
          code: error.code,
          recoverSwitch: Boolean(switchPending),
          canSwitch: !switchPending && ["SMS_STATE_CHANGED", "REDEEM_RATE_LIMITED"].includes(error.code),
        });
      } finally { switching = false; }
    },
    async getNumber() {
      if (started) throw new GptpluschSmsError("此 CDK 已提交过，请核对本次取号结果");
      started = true;
      if (options.keepSession) {
        try { return await retainedNumber(); }
        catch (error) {
          if (controller.signal.aborted && ticket) await release(requestId).catch(() => {});
          throw error;
        }
      }
      try {
        controller.signal.throwIfAborted();
        await options.claim?.(cdk);
        controller.signal.throwIfAborted();
        const redeemed = await allocate("redeem");
        if (typeof redeemed.ticket !== "string" || !redeemed.ticket || redeemed.ticket.length > 16384) {
          throw new GptpluschSmsError("兑换结果未确认，请到平台核对，勿重复提交 CDK");
        }
        ticket = redeemed.ticket;
        direct = direct || redeemed.mode === "direct";
        controller.signal.throwIfAborted();
        if (redeemed.business !== "OpenAI") throw new GptpluschSmsError("此 CDK 不是 OpenAI 业务，请更换 OpenAI 短效接码 CDK");
        const deadline = Date.now() + phoneTimeout;
        let state = await readUntil(deadline);
        controller.signal.throwIfAborted();
        if (!direct && state.status === "READY") {
          try { state = await allocate("start"); }
          catch (error) {
            if (error.terminal) throw error;
            if (error.retryAfterMs) await delay(error.retryAfterMs, undefined, { signal: controller.signal });
            // Do not repeat start after an uncertain response.
            state = await readUntil(deadline);
          }
        }
        controller.signal.throwIfAborted();
        check(state);
        if (state.code || state.status === "CODE_RECEIVED") throw new GptpluschSmsError("该号码已有验证码，请到平台核对，或使用新的 CDK");
        if (state.status !== "WAITING_SMS" || !/^\+[1-9]\d{6,14}$/.test(state.phone)) {
          throw new GptpluschSmsError("手机号尚未就绪或格式无效，请到平台核对本次取号");
        }
        number = state.phone;
        attempt = state.attempt ?? null;
        numberAcquiredAt = now();
        if (direct && (!Number.isSafeInteger(attempt) || attempt < 1)) throw new GptpluschSmsError("接码轮次无效，请到平台核对");
        syncState(state);
        return { requestId, number };
      } catch (error) {
        let cleanup = "";
        if (ticket) {
          try { await release(requestId); }
          catch (releaseError) { cleanup = `；${releaseError.message}`; }
        }
        throw new GptpluschSmsError((error instanceof GptpluschSmsError ? error.message.replace(/^gptplusch：/, "") : "自动取号已停止，请到平台核对") + cleanup);
      }
    },
    async getSms(id) {
      if (id !== requestId || !ticket || !number) throw new GptpluschSmsError("本次接码编号不匹配");
      controller.signal.throwIfAborted();
      const state = await request("status");
      controller.signal.throwIfAborted();
      check(state);
      syncState(state);
      markReceived(state);
      if (state.status === "WAITING_SMS" && !state.code) return { status: "waiting", ...(direct ? { canSwitch: switchable(state) } : {}) };
      if (state.status !== "CODE_RECEIVED" || !/^\d{6}$/.test(state.code)) throw new GptpluschSmsError("验证码状态或格式无效，请到平台核对");
      return { status: "received", code: state.code };
    },
  };
  if (options.keepSession) {
    const getSms = client.getSms;
    const switchDirect = client.switchNumber;
    client.getSms = async id => {
      for (;;) {
        try { return await getSms(id); }
        catch (error) { if (!retryable(error)) throw error; await retryWait(error); }
      }
    };
    client.switchNumber = async (id, switchOptions = {}) => {
      if (!direct) return switchOrdinary(id, switchOptions);
      if (switchOptions.ignoreReceived) received = false;
      for (;;) {
        try { return await switchDirect(id, switchOptions); }
        catch (error) {
          if (!error.recoverSwitch && !error.canSwitch && !retryable(error)) throw error;
          await retryWait(error);
        }
      }
    };
  }
  return client;
}
