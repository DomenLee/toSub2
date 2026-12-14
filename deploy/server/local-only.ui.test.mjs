import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

export async function testLocalOnlyUI(directory) {
  const assets = path.join(directory, "web/dist/assets");
  const bundle = (await fs.readdir(assets)).find(name => name.endsWith(".js"));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "https://console.example.invalid", runScripts: "outside-only", pretendToBeVisual: true });
  const document = dom.window.document;
  dom.window.Response = Response;
  const job = { id: "11111111-1111-4111-8111-111111111111", email: "local@example.invalid", status: "completed", skipPool: true, canDownload: true, createdAt: new Date().toISOString(), attempt: 1 };
  const submissions = [];
  let groupReads = 0;
  const exports = [];
  dom.window.fetch = async (endpoint, options = {}) => {
    let result = {};
    if (endpoint === "/api/auth/session") result = { username: "admin", token: "FIXTURE", expiresIn: 1800000 };
    else if (endpoint === "/api/bootstrap") result = { token: "FIXTURE", features: { bulkActions: true, sourceExport: true, poolOptions: true } };
    else if (endpoint === "/api/jobs/query" || String(endpoint).startsWith("/api/jobs?")) result = { jobs: [job], selection: [job], stats: { active: 0, queued: 0, completed: 1 }, pagination: { page: 1, totalPages: 1, total: 1 } };
    else if (endpoint === "/api/auto-sync") result = { items: [], repair: { enabled: false } };
    else if (endpoint === "/api/auto-sync/groups") {
      if (++groupReads === 1) return new Response(JSON.stringify({ error: "模拟分组请求失败" }), { status: 503 });
      result = { items: [
        { id: 1, name: "标准", rate: 1.8, defaultSelected: true },
        { id: 2, name: "低倍率", rate: 1, defaultSelected: false },
        { id: 3, name: "专属", rate: 1, exclusive: true, defaultSelected: true },
      ] };
    }
    else if (endpoint === "/api/jobs/batch") {
      submissions.push(JSON.parse(options.body));
      if (submissions.length === 1) return new Response(JSON.stringify({ error: "local@example.invalid 已有任务的号池设置不同，请从本批移除此邮箱" }), { status: 409 });
      result = { jobs: [job], created: 1, updated: 0 };
    } else if (endpoint === "/api/jobs/export-source") {
      exports.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ error: "local@example.invalid 的密码读取失败，请重新导入该账号资料" }), { status: 409 });
    }
    return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
  };
  async function until(check) {
    for (let i = 0; i < 100; i++) { if (check()) return; await delay(20); }
    throw new Error("Local-only UI timed out: " + document.body.textContent);
  }
  try {
    dom.window.eval(await fs.readFile(path.join(assets, bundle), "utf8"));
    await until(() => document.querySelector(".job-row"));
    assert.ok(document.querySelector(".job-row.pool-unlinked"));
    assert.match(document.querySelector(".job-row").textContent, /仅授权.*不入池/);
    document.querySelector(".batch-add-button").click();
    await until(() => document.querySelector(".batch-pool-option input"));
    const checkbox = document.querySelector(".batch-pool-option input");
    assert.equal(checkbox.checked, false);
    await until(() => document.querySelector(".pool-options [role=alert]"));
    document.querySelector(".pool-group-header button").click();
    const boxes = () => [...document.querySelectorAll(".pool-groups input")];
    await until(() => boxes().length === 3);
    assert.deepEqual(boxes().map(box => box.checked), [true, false, true]);
    boxes()[1].click();
    document.querySelector(".pool-priority input").click();
    checkbox.click();
    await until(() => !document.querySelector(".pool-options"));
    const textarea = document.querySelector("#batch-input");
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(textarea, "local@example.invalid");
    textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await until(() => !document.querySelector('form[role="dialog"] button[type="submit"]').disabled);
    document.querySelector('form[role="dialog"] button[type="submit"]').click();
    await until(() => document.querySelector('.dialog-error[role="alert"]'));
    assert.equal(submissions[0].skipPool, true);
    assert.equal(submissions[0].forcePriority, undefined);
    assert.equal(submissions[0].poolGroupIds, undefined);
    assert.match(document.querySelector('.dialog-error[role="alert"]').textContent, /local@example.invalid.*移除/);
    assert.equal(checkbox.checked, true);
    assert.equal(textarea.value, "local@example.invalid");
    document.querySelector('form[role="dialog"] button[type="submit"]').click();
    await until(() => !document.querySelector("#batch-input"));
    document.querySelector(".batch-add-button").click();
    await until(() => document.querySelectorAll(".batch-pool-option input").length === 2);
    const [skipPool, sessionOnly] = document.querySelectorAll(".batch-pool-option input");
    assert.equal(skipPool.checked, false, "new batches default to sync");
    assert.equal(sessionOnly.checked, false, "new batches default to Codex authorization");
    sessionOnly.click();
    assert.equal(sessionOnly.checked, true);
    assert.equal(skipPool.checked, false);
    skipPool.click();
    assert.equal(skipPool.checked, true);
    assert.equal(sessionOnly.checked, false, "authorization modes must be mutually exclusive");
    sessionOnly.click();
    const sessionTextarea = document.querySelector("#batch-input");
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(sessionTextarea, "session@example.invalid");
    sessionTextarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await until(() => !document.querySelector('form[role="dialog"] button[type="submit"]').disabled);
    document.querySelector('form[role="dialog"] button[type="submit"]').click();
    await until(() => !document.querySelector("#batch-input"));
    assert.equal(submissions[2].sessionOnly, true);
    assert.equal(submissions[2].skipPool, false);
    assert.equal(submissions[2].poolGroupIds, undefined);
    document.querySelector(".batch-add-button").click();
    await until(() => boxes().length === 3);
    assert.equal(document.querySelector(".pool-priority input").checked, false);
    const batch = document.querySelector("#batch-input");
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(batch, "pool@example.invalid");
    batch.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const submit = document.querySelector('form[role="dialog"] button[type="submit"]');
    await until(() => !submit.disabled);
    boxes()[0].click();
    boxes()[2].click();
    await until(() => submit.disabled);
    assert.match(document.querySelector(".pool-options [role=alert]").textContent, /至少选择/);
    document.querySelector(".pool-group-header button").click();
    await until(() => !submit.disabled);
    assert.deepEqual(boxes().map(box => box.checked), [true, false, true]);
    boxes()[2].click();
    boxes()[1].click();
    document.querySelector(".pool-priority input").click();
    submit.click();
    await until(() => !document.querySelector("#batch-input"));
    assert.deepEqual(submissions[3].poolGroupIds, [1, 2]);
    assert.equal(submissions[3].forcePriority, true);
    console.log("PASS: compiled pool groups, retry, reset, opt-out, empty selection and force priority");
    document.querySelector('.select-cell input').click();
    await until(() => [...document.querySelectorAll("button")].some(button => button.textContent.includes("导出账密")));
    const button = text => [...document.querySelectorAll("button")].find(item => item.textContent.includes(text));
    button("导出账密").click();
    await until(() => exports.length === 1);
    assert.equal(exports[0].format, "credentials");
    await until(() => !button("导出原始信息").disabled);
    button("导出原始信息").click();
    await until(() => exports.length === 2);
    assert.equal(exports[1].format, undefined);
    const css = (await fs.readdir(assets)).find(name => name.endsWith(".css"));
    assert.match(await fs.readFile(path.join(assets, css), "utf8"), /\.pool-unlinked[^}]*background:#f1f3f5/);
    console.log("PASS: compiled batch opt-out and session-only checkboxes, mutual exclusion, default reset, visible mode conflict, gray account row and both bulk export actions");
  } finally { dom.window.close(); }
}
