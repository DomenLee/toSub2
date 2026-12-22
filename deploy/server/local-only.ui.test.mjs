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
  const job = { id: "11111111-1111-4111-8111-111111111111", email: "local@example.invalid", status: "completed", skipPool: true, canDownload: true, proxyProtected: true, proxyIp: "203.0.113.42", proxyCountry: "JP", autoRetryPaused: true, lastError: "old transient error", createdAt: new Date().toISOString(), attempt: 1 };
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
    assert.doesNotMatch(document.querySelector(".job-row .account-meta")?.textContent || "", /代理保护中/);
    const proxyLineText = document.querySelector(".job-row .step-cell .proxy-protected-line")?.textContent || "";
    assert.doesNotMatch(proxyLineText, /代理保护中/);
    assert.match(proxyLineText, /203\.0\.113\.42/);
    assert.match(proxyLineText, /JP/);
    assert.equal(document.querySelector(".job-row .step-cell .row-error"), null, "completed job must not show stale paused/lastError banners");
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

  // Category tabs, overview pool/non-pool stats, and single/batch enable-pool UI test
  const dom2 = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "https://console.example.invalid", runScripts: "outside-only", pretendToBeVisual: true });
  const doc2 = dom2.window.document;
  dom2.window.Response = Response;
  let mixedJobs = [
    { id: "22222222-1111-4111-8111-111111111111", email: "pool@example.invalid", status: "completed", skipPool: false, sessionOnly: false, localBatchColor: null, localBatchId: null, canDownload: true, createdAt: new Date(Date.now() - 3000).toISOString(), attempt: 1 },
    { id: "22222222-1111-4111-8111-222222222222", email: "local1@example.invalid", status: "completed", skipPool: true, sessionOnly: false, localBatchColor: 2, localBatchId: "batch-sand", canDownload: true, createdAt: new Date(Date.now() - 2000).toISOString(), attempt: 1 },
    { id: "22222222-1111-4111-8111-333333333333", email: "local2@example.invalid", status: "completed", skipPool: true, sessionOnly: false, localBatchColor: 2, localBatchId: "batch-sand", canDownload: true, createdAt: new Date(Date.now() - 1000).toISOString(), attempt: 1 },
    { id: "22222222-1111-4111-8111-444444444444", email: "sess@example.invalid", status: "completed", skipPool: true, sessionOnly: true, sessionReady: true, localBatchColor: 5, localBatchId: "batch-teal", canDownload: false, createdAt: new Date().toISOString(), attempt: 1 },
  ];
  const enablePoolCalls = [];
  const batchExportCalls = [];
  dom2.window.fetch = async (endpoint, options = {}) => {
    let result = {};
    if (endpoint === "/api/auth/session") result = { username: "admin", token: "FIXTURE", expiresIn: 1800000 };
    else if (endpoint === "/api/bootstrap") result = { token: "FIXTURE", features: { bulkActions: true, sourceExport: true, linkedAccounts: true, poolOptions: true } };
    else if (endpoint === "/api/jobs/query" || String(endpoint).startsWith("/api/jobs?")) result = { jobs: mixedJobs, selection: mixedJobs, stats: { active: 0, queued: 0, completed: mixedJobs.length }, pagination: { page: 1, totalPages: 1, total: mixedJobs.length } };
    else if (endpoint === "/api/auto-sync") result = { items: [], repair: { enabled: false } };
    else if (endpoint === "/api/auto-sync/groups") {
      result = { items: [
        { id: 1, name: "标准", rate: 1.8, defaultSelected: true },
        { id: 2, name: "低倍率", rate: 1, defaultSelected: false },
      ] };
    } else if (endpoint === "/api/linked-accounts") {
      const ids = JSON.parse(options.body).ids;
      result = { items: ids.map(id => {
        const j = mixedJobs.find(item => item.id === id);
        if (j?.skipPool || j?.sessionOnly) return { id, email: j.email, accountID: null, status: "local" };
        return { id, email: j?.email, accountID: 101, status: "ready", accountStatus: "active", schedulable: true, reauthRequired: false, groups: [{ id: 1, name: "标准" }] };
      }) };
    } else if (endpoint === "/api/jobs/enable-pool") {
      const body = JSON.parse(options.body);
      enablePoolCalls.push(body);
      const updated = [];
      mixedJobs = mixedJobs.map(j => {
        if (!body.ids.includes(j.id)) return j;
        const next = { ...j, skipPool: false, poolGroupIds: body.poolGroupIds, forcePriority: Boolean(body.forcePriority), lastOperationType: "enable_pool" };
        updated.push(next);
        return next;
      });
      result = { jobs: updated, updated: updated.length };
    } else if (endpoint === "/api/jobs/export-source") {
      batchExportCalls.push(JSON.parse(options.body));
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
    }
    return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
  };
  async function until2(check) {
    for (let i = 0; i < 100; i++) { if (check()) return; await delay(20); }
    throw new Error("Category UI timed out: " + doc2.body.textContent);
  }
  try {
    dom2.window.eval(await fs.readFile(path.join(assets, bundle), "utf8"));
    await until2(() => doc2.querySelectorAll(".job-row").length === 4);
    const tab = key => doc2.querySelector(`.account-category-tabs button[data-category="${key}"]`);
    assert.equal(tab("all").querySelector(".tab-count").textContent, "4");
    assert.equal(tab("pool").querySelector(".tab-count").textContent, "1");
    assert.equal(tab("local").querySelector(".tab-count").textContent, "3");
    tab("pool").click();
    await until2(() => doc2.querySelectorAll(".job-row").length === 1);
    assert.match(doc2.querySelector(".job-row").textContent, /pool@example\.invalid/);
    tab("local").click();
    await until2(() => doc2.querySelectorAll(".job-row").length === 3);
    assert.equal([...doc2.querySelectorAll(".job-row")].some(r => r.textContent.includes("pool@example.invalid")), false);
    // Single-row enable-pool: available for local1, absent for sess; verify batch color classes
    const local1Row = [...doc2.querySelectorAll(".job-row")].find(r => r.textContent.includes("local1@example.invalid"));
    const local2Row = [...doc2.querySelectorAll(".job-row")].find(r => r.textContent.includes("local2@example.invalid"));
    const sessRow = [...doc2.querySelectorAll(".job-row")].find(r => r.textContent.includes("sess@example.invalid"));
    assert.ok(local1Row.classList.contains("local-batch-color-2"), "local1 must have batch color class 2");
    assert.ok(local2Row.classList.contains("local-batch-color-2"), "local2 in same batch must share color class 2");
    assert.ok(sessRow.classList.contains("local-batch-color-5"), "session-only row must have its batch color class 5");
    // Recent color group filter & one-click select for batch export
    const sandChip = doc2.querySelector('.batch-color-chip[data-batch-key="batch-sand"]');
    assert.ok(sandChip, "recent color group chip must be rendered for batch-sand");
    sandChip.click();
    await until2(() => doc2.querySelectorAll(".job-row").length === 2);
    const selectGroupBtn = doc2.querySelector(".batch-select-group");
    assert.ok(selectGroupBtn && selectGroupBtn.textContent.includes("全选该组（2）"));
    selectGroupBtn.click();
    await until2(() => [...doc2.querySelectorAll("button")].some(b => b.textContent.includes("导出账密")));
    [...doc2.querySelectorAll("button")].find(b => b.textContent.includes("导出账密")).click();
    await until2(() => batchExportCalls.length === 1);
    assert.deepEqual(batchExportCalls[0], { ids: ["22222222-1111-4111-8111-222222222222", "22222222-1111-4111-8111-333333333333"], format: "credentials" });
    // Clear batch filter to continue testing enable-pool
    sandChip.click();
    await until2(() => doc2.querySelectorAll(".job-row").length === 3);
    const local1RowAfter = [...doc2.querySelectorAll(".job-row")].find(r => r.textContent.includes("local1@example.invalid"));
    assert.ok(local1RowAfter.querySelector(".enable-pool-button"), "local-only row must offer enable-pool");
    assert.equal([...doc2.querySelectorAll(".job-row")].find(r => r.textContent.includes("sess@example.invalid")).querySelector(".enable-pool-button"), null, "session-only row must not offer enable-pool");
    local1RowAfter.querySelector(".enable-pool-button").click();
    await until2(() => doc2.querySelector(".enable-pool-list"));
    await until2(() => doc2.querySelectorAll(".pool-groups input").length === 2);
    doc2.querySelectorAll(".pool-groups input")[1].click();
    doc2.querySelector(".pool-priority input").click();
    doc2.querySelector('form[role="dialog"] button[type="submit"]').click();
    await until2(() => enablePoolCalls.length === 1 && !doc2.querySelector(".enable-pool-list"));
    assert.deepEqual(enablePoolCalls[0], { ids: ["22222222-1111-4111-8111-222222222222"], poolGroupIds: [1, 2], forcePriority: true });
    await until2(() => tab("pool").querySelector(".tab-count").textContent === "2" && tab("local").querySelector(".tab-count").textContent === "2");
    // Batch enable-pool: select local2 + sess -> shows 批量转入号池（1）and skips sess
    doc2.querySelector('input[aria-label="选择 local2@example.invalid"]').click();
    doc2.querySelector('input[aria-label="选择 sess@example.invalid"]').click();
    await until2(() => [...doc2.querySelectorAll("button")].some(b => b.textContent.includes("批量转入号池（1）")));
    [...doc2.querySelectorAll("button")].find(b => b.textContent.includes("批量转入号池（1）")).click();
    await until2(() => doc2.querySelector(".enable-pool-list"));
    assert.match(doc2.querySelector('[role="dialog"]').textContent, /已自动跳过 1 个/);
    doc2.querySelector('form[role="dialog"] button[type="submit"]').click();
    await until2(() => enablePoolCalls.length === 2 && !doc2.querySelector(".enable-pool-list"));
    assert.deepEqual(enablePoolCalls[1].ids, ["22222222-1111-4111-8111-333333333333"]);
    await until2(() => tab("pool").querySelector(".tab-count").textContent === "3" && tab("local").querySelector(".tab-count").textContent === "1");
    // Overview separates pool vs non-pool stats
    doc2.querySelector('nav button[data-screen="overview"]').click();
    await until2(() => doc2.querySelector(".account-summary"));
    assert.match(doc2.querySelector(".account-summary").textContent, /号池账号3非号池 1 · 共 4/);
    console.log("PASS: compiled account category tabs, single/batch enable-pool dialog and overview pool/non-pool breakdown");
  } finally { dom2.window.close(); }
}
