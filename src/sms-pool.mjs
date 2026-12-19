import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { normalizeGptpluschCdk } from "./gptplusch-sms.mjs";

// The production credential key is reused; CDKs never enter task metadata or public responses.
export function createSmsPool({ filePath, keyFile = process.env.CREDENTIAL_KEY_FILE || "/run/secrets/credential-key", claimsDirectory }) {
  let queue = Promise.resolve();
  const run = task => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };
  const digest = code => crypto.createHash("sha256").update(code).digest("hex");
  const publicState = items => ({
    available: items.filter(item => item.status === "available").length,
    items: items.map(({ id, cdk, tail, status, email, updatedAt }) => ({ id, cdk, tail, status, email, updatedAt })),
  });
  async function key() {
    const value = (await fs.readFile(keyFile, "utf8")).trim();
    if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error("invalid key");
    return Buffer.from(value, "hex");
  }
  async function read() {
    let text;
    try { text = await fs.readFile(filePath, "utf8"); }
    catch (error) { if (error.code === "ENOENT") return []; throw new Error("CDK 池读取失败，请管理员检查存储后重试"); }
    try {
      const saved = JSON.parse(text);
      const decipher = crypto.createDecipheriv("aes-256-gcm", await key(), Buffer.from(saved.iv, "hex"));
      decipher.setAAD(Buffer.from("tosub2:sms-pool:v1"));
      decipher.setAuthTag(Buffer.from(saved.tag, "hex"));
      const data = JSON.parse(Buffer.concat([decipher.update(Buffer.from(saved.data, "base64")), decipher.final()]).toString());
      if (data.version !== 1 || !Array.isArray(data.items)) throw new Error("invalid pool");
      return data.items;
    } catch { throw new Error("CDK 池读取失败，请管理员核对加密密钥和存储，原卡池已保留"); }
  }
  async function save(items) {
    const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
    try {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", await key(), iv);
      cipher.setAAD(Buffer.from("tosub2:sms-pool:v1"));
      const data = Buffer.concat([cipher.update(JSON.stringify({ version: 1, items })), cipher.final()]);
      await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      await fs.writeFile(temp, JSON.stringify({ iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), data: data.toString("base64") }), { mode: 0o600 });
      await fs.rename(temp, filePath);
    } catch {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw new Error("CDK 池保存失败，请管理员检查加密密钥和存储后重试");
    }
  }
  async function submitted(id) {
    try { await fs.stat(path.join(claimsDirectory, `${id}.json`)); return true; }
    catch (error) { if (error.code === "ENOENT") return false; throw new Error("CDK 提交记录读取失败，请管理员检查存储后重试"); }
  }
  return {
    summary: () => run(async () => publicState(await read())),
    importText: text => run(async () => {
      if (typeof text !== "string" || Buffer.byteLength(text) > 128 * 1024) throw new Error("导入内容无效，一次最多 128 KB");
      const lines = text.split(/\r?\n/).map((value, index) => ({ value: value.trim(), line: index + 1 })).filter(item => item.value);
      if (!lines.length || lines.length > 500) throw new Error("每行一张 CDK，一次导入 1～500 张");
      const items = await read();
      if (items.length + lines.length > 10000) throw new Error("CDK 池最多保存 10000 条记录");
      const errors = [];
      let added = 0, duplicate = 0;
      for (const { value, line } of lines) {
        let cdk;
        try { cdk = normalizeGptpluschCdk(value); }
        catch { errors.push({ line, error: "卡密格式无效，请检查该行" }); continue; }
        const id = digest(cdk);
        if (items.some(item => item.id === id)) { duplicate++; continue; }
        const status = await submitted(id) ? "review" : "available";
        items.push({ id, cdk, tail: cdk.slice(-4), status, email: null, jobId: null, updatedAt: new Date().toISOString() });
        added++;
      }
      await save(items);
      return { ...publicState(items), added, duplicate, errors };
    }),
    claim: (jobId, email) => run(async () => {
      const items = await read();
      let changed = false;
      for (const item of items) {
        if (item.status !== "available") continue;
        if (await submitted(item.id)) { item.status = "review"; changed = true; continue; }
        Object.assign(item, { status: "assigned", jobId, email, updatedAt: new Date().toISOString() });
        await save(items);
        return { id: item.id, cdk: item.cdk };
      }
      if (changed) await save(items);
      return null;
    }),
    settle: (id, jobId, status) => run(async () => {
      if (!["used", "review", "scrapped"].includes(status)) throw new Error("无效卡池状态");
      const items = await read();
      const item = items.find(value => value.id === id && value.jobId === jobId);
      if (!item || item.status === "used") return;
      item.status = status;
      item.updatedAt = new Date().toISOString();
      await save(items);
    }),
    markScrapped: (rawCdk, jobId, email) => run(async () => {
      let cdk;
      try { cdk = normalizeGptpluschCdk(rawCdk); }
      catch { return; }
      const id = digest(cdk);
      const items = await read();
      const now = new Date().toISOString();
      const existing = items.find(value => value.id === id);
      if (existing) {
        if (existing.status === "used") return;
        existing.status = "scrapped";
        existing.jobId = jobId ?? existing.jobId ?? null;
        existing.email = email || existing.email || null;
        existing.updatedAt = now;
      } else {
        if (items.length >= 10000) return;
        items.push({ id, cdk, tail: cdk.slice(-4), status: "scrapped", email: email || null, jobId: jobId ?? null, updatedAt: now });
      }
      await save(items);
    }),
    recover: () => run(async () => {
      const items = await read();
      if (!items.some(item => item.status === "assigned")) return;
      for (const item of items) if (item.status === "assigned") item.status = "review";
      await save(items);
    }),
    remove: ids => run(async () => {
      if (!Array.isArray(ids) || !ids.length || ids.length > 10000) throw new Error("请选择要删除的 CDK");
      const targetIds = new Set(ids.map(value => String(value || "").trim()).filter(Boolean));
      if (!targetIds.size) throw new Error("请选择要删除的 CDK");
      const items = await read();
      const next = [];
      let deleted = 0;
      let skippedAssigned = 0;
      for (const item of items) {
        if (!targetIds.has(item.id)) {
          next.push(item);
          continue;
        }
        if (item.status === "assigned") {
          skippedAssigned++;
          next.push(item);
          continue;
        }
        deleted++;
      }
      if (deleted > 0) await save(next);
      return { ...publicState(next), deleted, skippedAssigned };
    }),
    extract: (count, mode = "mark_used") => run(async () => {
      const target = Number(count);
      if (!Number.isInteger(target) || target < 1 || target > 10000) throw new Error("提取数量须为 1～10000 的整数");
      if (!["mark_used", "remove", "keep"].includes(mode)) throw new Error("无效提取方式");
      const items = await read();
      const picked = [];
      let changed = false;
      for (const item of items) {
        if (item.status !== "available") continue;
        if (await submitted(item.id)) {
          item.status = "review";
          changed = true;
          continue;
        }
        picked.push(item);
        if (picked.length === target) break;
      }
      if (picked.length < target) {
        if (changed) await save(items);
        throw new Error(picked.length === 0 ? "当前没有可用的 CDK" : `当前可用 CDK 仅剩 ${picked.length} 张，不足 ${target} 张`);
      }
      const now = new Date().toISOString();
      const pickedIds = new Set(picked.map(item => item.id));
      let next = items;
      if (mode === "mark_used") {
        for (const item of picked) {
          Object.assign(item, { status: "used", email: "手动提取", jobId: null, updatedAt: now });
        }
        await save(items);
      } else if (mode === "remove") {
        next = items.filter(item => !pickedIds.has(item.id));
        await save(next);
      } else if (changed) {
        await save(items);
      }
      return { ...publicState(next), extracted: picked.map(item => item.cdk), count: picked.length, mode };
    }),
  };
}
