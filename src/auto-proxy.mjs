import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const DEFAULT_711_PROVIDER = "711proxy";
export const DEFAULT_711_PROTOCOL = "http";
export const DEFAULT_711_PORT = 20000;
export const DEFAULT_711_REGION = "JP";
export const SUPPORTED_711_REGIONS = ["JP", "US"];

const ALLOWED_PROTOCOLS = new Set(["http", "https", "socks5", "socks5h"]);
const ALLOWED_REGIONS = new Set(SUPPORTED_711_REGIONS);
const AAD = Buffer.from("tosub2:auto-proxy:v1");

export function random711SessionId() {
  return String(crypto.randomInt(10_000_000, 100_000_000));
}

export function normalize711BaseUsername(value) {
  let username = String(value || "").trim();
  if (!username) return "";
  username = username
    .replace(/-region-[A-Za-z]{2}(?=-|$)/gi, "")
    .replace(/-st-[^-]+(?=-|$)/gi, "")
    .replace(/-city-[^-]+(?=-|$)/gi, "")
    .replace(/-session-[A-Za-z0-9]+(?=-|$)/gi, "")
    .replace(/-sessTime-\d+(?=-|$)/gi, "")
    .replace(/-+$/g, "")
    .trim();
  return username;
}

export function normalize711Region(value, fallback = DEFAULT_711_REGION) {
  if (value === undefined || value === null) return fallback;
  const trimmed = String(value).trim().toUpperCase();
  if (!trimmed || trimmed === "ALL" || trimmed === "RANDOM") return "";
  if (!/^[A-Z]{2}$/.test(trimmed)) {
    throw new Error("国家代码格式无效，请填写 2 位大写字母（如 JP、US），或留空表示全球随机");
  }
  return trimmed;
}

export function normalize711Protocol(value) {
  const protocol = String(value || DEFAULT_711_PROTOCOL).trim().toLowerCase().replace(/:\/\/$/, "").replace(/:$/, "");
  if (!ALLOWED_PROTOCOLS.has(protocol)) {
    throw new Error("代理协议仅支持 http、https、socks5 或 socks5h");
  }
  return protocol;
}

export function normalize711Host(value) {
  const host = String(value || "").trim().replace(/^https?:\/\//i, "").replace(/^socks5h?:\/\//i, "").replace(/\/.*$/, "");
  if (!host || /[\s/@:?#\\]/.test(host)) {
    throw new Error("代理主机格式无效，例如 global.711proxy.com 或 as.711proxy.com");
  }
  return host;
}

export function normalize711Port(value) {
  const raw = value === undefined || value === null || String(value).trim() === "" ? DEFAULT_711_PORT : value;
  const port = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("代理端口必须是 1 到 65535 之间的整数（动态住宅代理 - IP 默认 20000）");
  }
  return port;
}

export function parse711ProxyString(raw) {
  const text = String(raw || "").trim();
  if (!text) throw new Error("请输入 711Proxy 代理字符串");

  let protocol = DEFAULT_711_PROTOCOL;
  let host = "";
  let port = DEFAULT_711_PORT;
  let rawUsername = "";
  let password = "";

  if (/^(?:https?|socks5h?):\/\//i.test(text)) {
    let parsed;
    try {
      parsed = new URL(text);
    } catch {
      throw new Error("代理 URL 格式无效");
    }
    protocol = normalize711Protocol(parsed.protocol.replace(/:$/, ""));
    host = normalize711Host(parsed.hostname);
    port = normalize711Port(parsed.port || DEFAULT_711_PORT);
    rawUsername = decodeURIComponent(parsed.username || "");
    password = decodeURIComponent(parsed.password || "");
  } else {
    const parts = text.split(":");
    if (parts.length < 4) {
      throw new Error("代理字符串格式应为 host:port:username:password 或 http://username:password@host:port");
    }
    host = normalize711Host(parts[0]);
    port = normalize711Port(parts[1]);
    rawUsername = parts[2].trim();
    password = parts.slice(3).join(":").trim();
  }

  const regionMatch = /(?:^|-)region-([A-Za-z]{2})(?=-|$)/i.exec(rawUsername);
  const username = normalize711BaseUsername(rawUsername);
  if (!username) throw new Error("未能解析出 711Proxy 子账户用户名");
  if (!password) throw new Error("未能解析出 711Proxy 密码");

  return {
    protocol,
    host,
    port,
    username,
    password,
    region: regionMatch ? regionMatch[1].toUpperCase() : DEFAULT_711_REGION,
  };
}

export function fallback711Region(region) {
  const normalized = String(region || "").trim().toUpperCase();
  if (normalized === "JP") return "US";
  if (normalized === "US") return "JP";
  return null;
}

export function build711ProxyUrl(config, sessionId = random711SessionId()) {
  if (!config || !config.host || !config.username || !config.password) return null;
  const protocol = normalize711Protocol(config.protocol);
  const host = normalize711Host(config.host);
  const port = normalize711Port(config.port);
  const baseUsername = normalize711BaseUsername(config.username);
  if (!baseUsername) return null;
  const region = normalize711Region(config.region, DEFAULT_711_REGION);
  const segments = [baseUsername];
  if (region) segments.push(`region-${region}`);
  segments.push(`session-${String(sessionId).trim() || random711SessionId()}`);
  const fullUsername = segments.join("-");
  return `${protocol}://${encodeURIComponent(fullUsername)}:${encodeURIComponent(String(config.password))}@${host}:${port}`;
}

export function createAutoProxyStore({
  filePath,
  keyFile = process.env.CREDENTIAL_KEY_FILE || "/run/secrets/credential-key",
}) {
  let queue = Promise.resolve();
  let cached = null;
  let loadError = null;

  const run = (task) => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  async function readKey() {
    const value = (await fs.readFile(keyFile, "utf8")).trim();
    if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error("invalid key");
    return Buffer.from(value, "hex");
  }

  async function readDisk() {
    let text;
    try {
      text = await fs.readFile(filePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw new Error("自动代理配置读取失败，请管理员检查存储后重试");
    }
    try {
      const saved = JSON.parse(text);
      const decipher = crypto.createDecipheriv("aes-256-gcm", await readKey(), Buffer.from(saved.iv, "hex"));
      decipher.setAAD(AAD);
      decipher.setAuthTag(Buffer.from(saved.tag, "hex"));
      const data = JSON.parse(Buffer.concat([decipher.update(Buffer.from(saved.data, "base64")), decipher.final()]).toString("utf8"));
      if (!data || data.version !== 1) throw new Error("invalid config");
      return {
        version: 1,
        enabled: Boolean(data.enabled),
        provider: DEFAULT_711_PROVIDER,
        protocol: normalize711Protocol(data.protocol),
        host: normalize711Host(data.host),
        port: normalize711Port(data.port),
        username: normalize711BaseUsername(data.username),
        password: String(data.password || ""),
        region: normalize711Region(data.region, DEFAULT_711_REGION),
        updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null,
      };
    } catch {
      throw new Error("自动代理配置读取失败，请管理员核对加密密钥和存储");
    }
  }

  async function writeDisk(record) {
    const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
    try {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", await readKey(), iv);
      cipher.setAAD(AAD);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]);
      await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      await fs.writeFile(
        temp,
        JSON.stringify({
          iv: iv.toString("hex"),
          tag: cipher.getAuthTag().toString("hex"),
          data: encrypted.toString("base64"),
        }),
        { mode: 0o600 },
      );
      await fs.rename(temp, filePath);
    } catch {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw new Error("自动代理配置保存失败，请管理员检查加密密钥和存储后重试");
    }
  }

  function publicSummary(record) {
    if (!record) {
      return {
        enabled: false,
        configured: false,
        provider: DEFAULT_711_PROVIDER,
        protocol: DEFAULT_711_PROTOCOL,
        host: "",
        port: DEFAULT_711_PORT,
        username: "",
        hasPassword: false,
        region: DEFAULT_711_REGION,
        updatedAt: null,
        error: loadError || null,
      };
    }
    return {
      enabled: Boolean(record.enabled),
      configured: Boolean(record.host && record.username && record.password),
      provider: DEFAULT_711_PROVIDER,
      protocol: record.protocol,
      host: record.host,
      port: record.port,
      username: record.username,
      hasPassword: Boolean(record.password),
      region: record.region,
      updatedAt: record.updatedAt,
      error: null,
    };
  }

  return {
    load: () => run(async () => {
      try {
        cached = await readDisk();
        loadError = null;
      } catch (error) {
        cached = null;
        loadError = error.message;
      }
      return publicSummary(cached);
    }),

    summary: () => run(async () => {
      if (cached === null && !loadError) {
        try {
          cached = await readDisk();
        } catch (error) {
          loadError = error.message;
        }
      }
      return publicSummary(cached);
    }),

    save: (input = {}) => run(async () => {
      let existing = cached;
      if (existing === null && !loadError) {
        try {
          existing = await readDisk();
        } catch {
          existing = null;
        }
      }

      let parsed = null;
      if (typeof input.proxyString === "string" && input.proxyString.trim()) {
        parsed = parse711ProxyString(input.proxyString);
      }

      const protocol = normalize711Protocol(input.protocol ?? parsed?.protocol ?? existing?.protocol ?? DEFAULT_711_PROTOCOL);
      const host = normalize711Host(input.host ?? parsed?.host ?? existing?.host ?? "");
      const port = normalize711Port(input.port ?? parsed?.port ?? existing?.port ?? DEFAULT_711_PORT);
      const username = normalize711BaseUsername(input.username ?? parsed?.username ?? existing?.username ?? "");
      if (!username) throw new Error("请填写 711Proxy 子账户用户名");
      if (/[\s:@/?#\\]/.test(username)) throw new Error("子账户用户名格式无效");

      const submittedPassword = typeof input.password === "string" ? input.password.trim() : "";
      const password = submittedPassword || parsed?.password || existing?.password || "";
      if (!password) throw new Error("请填写 711Proxy 子账户密码");

      const regionInput = input.region !== undefined && String(input.region).trim() !== ""
        ? input.region
        : (parsed?.region && ALLOWED_REGIONS.has(parsed.region) ? parsed.region : (existing?.region && ALLOWED_REGIONS.has(existing.region) ? existing.region : DEFAULT_711_REGION));
      const region = normalize711Region(regionInput, DEFAULT_711_REGION);
      if (!ALLOWED_REGIONS.has(region)) {
        throw new Error("代理地区仅支持日本（JP）或美国（US）");
      }
      const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;

      const record = {
        version: 1,
        enabled,
        provider: DEFAULT_711_PROVIDER,
        protocol,
        host,
        port,
        username,
        password,
        region,
        updatedAt: new Date().toISOString(),
      };
      await writeDisk(record);
      cached = record;
      loadError = null;
      return publicSummary(record);
    }),

    clear: () => run(async () => {
      await fs.rm(filePath, { force: true });
      cached = null;
      loadError = null;
      return publicSummary(null);
    }),

    resolveProxyUrl(regionOverride = null) {
      if (!cached || !cached.enabled) return null;
      const override = regionOverride ? String(regionOverride).trim().toUpperCase() : "";
      const effectiveConfig = override && ALLOWED_REGIONS.has(override)
        ? { ...cached, region: override }
        : cached;
      return build711ProxyUrl(effectiveConfig, random711SessionId());
    },

    isEnabled() {
      return Boolean(cached?.enabled && cached?.host && cached?.username && cached?.password);
    },

    getRegion() {
      if (!cached || !cached.enabled) return null;
      return cached.region || null;
    },
  };
}
