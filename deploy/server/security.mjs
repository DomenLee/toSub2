import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { createAuth } from "./auth.mjs";

export const authorize = await createAuth();
const key = Buffer.from((await fs.readFile(process.env.CREDENTIAL_KEY_FILE || "/run/secrets/credential-key", "utf8")).trim(), "hex");
if (key.length !== 32) throw new Error("Credential encryption key must contain 32 bytes");
const credentialRoot = process.env.CREDENTIAL_ROOT || "/data/credentials";
const staticAssetCache = new Map();
const STATIC_CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};
const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".css", ".svg"]);

async function loadStaticAsset(filePath, relative) {
  const cached = staticAssetCache.get(filePath);
  if (cached) return cached;
  const raw = await fs.readFile(filePath);
  const ext = path.extname(relative);
  const etag = `W/"${crypto.createHash("sha1").update(raw).digest("base64url")}"`;
  const isHashedAsset = relative.startsWith("assets/");
  const cacheControl = isHashedAsset
    ? "public, max-age=31536000, immutable"
    : relative === "favicon.svg"
      ? "public, max-age=86400"
      : "no-cache";
  const shouldCompress = COMPRESSIBLE_EXTS.has(ext) && raw.length >= 512;
  const entry = {
    raw,
    br: shouldCompress ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } }) : null,
    gz: shouldCompress ? zlib.gzipSync(raw, { level: 6 }) : null,
    etag,
    contentType: STATIC_CONTENT_TYPES[ext] || "application/octet-stream",
    cacheControl,
  };
  if (staticAssetCache.size < 64) staticAssetCache.set(filePath, entry);
  return entry;
}

export async function serveStatic(req, res, pathname) {
  const relative = ["/", "/login"].includes(pathname) || /^\/gift\/[A-Za-z0-9_-]{32,64}$/.test(pathname) ? "index.html" : pathname.slice(1);
  const allowedAsset = relative === "favicon.svg" || /^assets\/[a-zA-Z0-9_.-]+\.(js|css|svg|png|woff2?)$/.test(relative);
  if (!["GET", "HEAD"].includes(req.method) || (relative !== "index.html" && !allowedAsset)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  try {
    const filePath = path.join(process.env.WEB_DIST || "/opt/tosub2/web/dist", relative);
    const asset = await loadStaticAsset(filePath, relative);
    if (req.headers?.["if-none-match"] === asset.etag) {
      res.writeHead(304, {
        ETag: asset.etag,
        "Cache-Control": asset.cacheControl,
        "X-Content-Type-Options": "nosniff",
      });
      res.end();
      return;
    }
    const acceptEncoding = String(req.headers?.["accept-encoding"] || "");
    const headers = {
      "Content-Type": asset.contentType,
      "Cache-Control": asset.cacheControl,
      ETag: asset.etag,
      "X-Content-Type-Options": "nosniff",
    };
    let payload = asset.raw;
    if (asset.br && /\bbr\b/i.test(acceptEncoding)) {
      payload = asset.br;
      headers["Content-Encoding"] = "br";
      headers.Vary = "Accept-Encoding";
    } else if (asset.gz && /\bgzip\b/i.test(acceptEncoding)) {
      payload = asset.gz;
      headers["Content-Encoding"] = "gzip";
      headers.Vary = "Accept-Encoding";
    }
    headers["Content-Length"] = payload.length;
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : payload);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    res.writeHead(404);
    res.end("Not found");
  }
}

export function createCredentialStore() {
  const filename = email => path.join(credentialRoot, crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex") + ".json");
  return {
    async save(email, credentials) {
      await fs.mkdir(credentialRoot, { recursive: true, mode: 0o700 });
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(email.trim().toLowerCase()));
      const data = Buffer.concat([cipher.update(JSON.stringify(credentials)), cipher.final()]);
      const target = filename(email);
      const temporary = target + "." + crypto.randomUUID();
      await fs.writeFile(temporary, JSON.stringify({ iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), data: data.toString("base64") }), { mode: 0o600 });
      await fs.rename(temporary, target);
    },
    async load(email) {
      let saved;
      try { saved = JSON.parse(await fs.readFile(filename(email), "utf8")); }
      catch (error) { if (error.code === "ENOENT") return { password: "", totpSecret: "", proxyUrl: "" }; throw error; }
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(saved.iv, "hex"));
      decipher.setAAD(Buffer.from(email.trim().toLowerCase()));
      decipher.setAuthTag(Buffer.from(saved.tag, "hex"));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(saved.data, "base64")), decipher.final()]).toString("utf8"));
    },
    async delete(email) { await fs.rm(filename(email), { force: true }); },
  };
}
