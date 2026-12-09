import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

export async function testMailboxUI(directory) {
  const assets = path.join(directory, "web/dist/assets");
  const bundle = (await fs.readdir(assets)).find(name => name.endsWith(".js"));
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example.invalid/", runScripts: "outside-only", pretendToBeVisual: true });
  const document = dom.window.document;
  dom.window.Response = Response;
  const job = { id: "11111111-1111-4111-8111-111111111111", email: "session@example.invalid", status: "completed", sessionOnly: true, sessionReady: true, skipPool: true, canChangeEmail: true, canForceRelogin: true, createdAt: new Date().toISOString() };
  const email = "mail@example.invalid";
  const requests = [];
  let blocked = false;
  let mode = "success";
  let popup;
  let finish;
  let pickupSignal;
  let sessionRequests = 0;
  let copied = "";
  let useRequests = 0;
  dom.window.navigator.clipboard = { writeText: async value => { copied = value; } };
  dom.window.open = (url, target) => {
    assert.equal(url, "about:blank");
    assert.equal(target, "_blank");
    if (blocked) return null;
    popup = { opener: dom.window, document: document.implementation.createHTMLDocument(), closed: false, close() { this.closed = true; }, location: { replace(url) { popup.destination = url; } } };
    popup.document.addEventListener("click", event => {
      if (event.target.tagName !== "A") return;
      event.preventDefault();
      assert.equal(event.target.rel, "noreferrer");
      assert.equal(event.target.referrerPolicy, "no-referrer");
      popup.destination = event.target.href;
    });
    return popup;
  };
  dom.window.fetch = async (endpoint, options = {}) => {
    let result = {};
    if (endpoint === "/api/auth/session") result = { username: "admin", token: "FIXTURE", expiresIn: 259200000 };
    else if (endpoint === "/api/bootstrap") result = { token: "FIXTURE", features: { emailPool: true, emailChange: true, linkedAccounts: true } };
    else if (endpoint === "/api/jobs/query" || endpoint.startsWith("/api/jobs?")) result = { jobs: [job], selection: [job], stats: {}, pagination: { page: 1, totalPages: 1, total: 1 } };
    else if (endpoint === "/api/linked-accounts") result = { items: [{ id: job.id, email: job.email, status: "local", message: "Session 已获取", groups: [] }] };
    else if (endpoint === "/api/account-session") {
      sessionRequests++;
      result = { session: '{"fixture":"session"}' };
    }
    else if (endpoint === "/api/auto-sync") result = { items: [], repair: {} };
    else if (endpoint === "/api/email-pool") result = { available: 1, items: [{ email, provider: "assurivo", status: "available" }] };
    else if (endpoint === "/api/email-pool/use") {
      useRequests += 1;
      result = { available: 0, reserved: 0, used: 1, blocked: 0, items: [{ email, provider: "assurivo", status: "used", manualUsed: true }] };
    }
    else if (endpoint === "/api/email-pool/pickup") {
      requests.push(JSON.parse(options.body));
      assert.equal(options.headers["x-console-token"], "FIXTURE");
      if (mode === "error") return new Response(JSON.stringify({ error: email + "：请核对邮箱导入资料后重试" }), { status: 409 });
      if (mode === "pending") {
        pickupSignal = options.signal;
        await new Promise(resolve => { finish = resolve; });
      }
      result = { url: mode === "invalid" ? "javascript:alert(1)" : "https://assurivo.com/console/open.php?mail=mail%40example.invalid&pwd=fixture-query&limit=5" };
    }
    return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
  };
  const button = name => [...document.querySelectorAll("button")].find(item => item.textContent.trim() === name);
  const pickup = () => document.querySelector('button[aria-label^="取件 "]');
  const useButton = () => document.querySelector('button[aria-label^="使用 "]');
  const copyButton = () => document.querySelector('button[aria-label^="复制取件地址 "]');
  async function until(check) {
    for (let i = 0; i < 150; i++) { if (check()) return; await delay(20); }
    throw new Error("Mailbox UI timed out");
  }
  try {
    dom.window.eval(await fs.readFile(path.join(assets, bundle), "utf8"));
    await until(() => document.querySelector(".job-row .actions-toggle"));
    const sessionCopy = document.querySelector('.job-row td[data-label="账号"] .account-session-copy');
    assert.ok(sessionCopy, "session-only copy is directly below account identity");
    assert.equal(document.querySelectorAll(".job-row .account-session-copy").length, 1);
    sessionCopy.click();
    await until(() => copied === '{"fixture":"session"}');
    assert.equal(sessionRequests, 1);
    assert.equal([...document.querySelectorAll(".row-actions-extra button")].some(item => item.textContent === "复制 Session"), false);
    document.querySelector(".job-row .actions-toggle").click();
    await until(() => button("换绑邮箱"));
    button("换绑邮箱").click();
    await until(() => document.querySelector("#change-email-input"));
    assert.match(document.querySelector('[role="dialog"]').textContent, /从邮箱池自动分配/);
    button("取消").click();
    button("邮箱池").click();
    await until(pickup);
    assert.equal(document.body.textContent.includes("fixture-query"), false);
    useButton().click();
    await until(() => useRequests === 1 && document.querySelector('[role="status"]')?.textContent.includes("不再自动分配"));
    assert.equal(useButton().disabled, true);
    copyButton().click();
    await until(() => copied.includes("/console/open.php"));
    assert.equal(copied.includes("fixture-query"), true);
    assert.equal(document.body.innerHTML.includes("fixture-query"), false);
    pickup().click();
    await until(() => popup.destination);
    assert.equal(popup.opener, null);
    assert.equal(popup.document.querySelector('meta[name="referrer"]').content, "no-referrer");
    assert.equal(new URL(popup.destination).pathname, "/console/open.php");
    assert.deepEqual(requests[0], { email });
    assert.equal(document.body.innerHTML.includes("fixture-query"), false);
    blocked = true;
    pickup().click();
    await until(() => document.querySelector('[role="alert"]')?.textContent.includes("拦截"));
    assert.equal(requests.length, 2);
    assert.match(document.querySelector('[role="alert"]').textContent, /mail@example.invalid/);
    blocked = false;
    mode = "error";
    pickup().click();
    await until(() => popup.closed && document.querySelector('[role="alert"]')?.textContent.includes("核对"));
    mode = "invalid";
    pickup().click();
    await until(() => popup.closed && document.querySelector('[role="alert"]')?.textContent.includes("地址无效"));
    mode = "pending";
    pickup().click();
    await until(() => finish);
    assert.equal(pickup().disabled, true);
    button("授权任务").click();
    await until(() => pickupSignal.aborted);
    assert.equal(popup.closed, true);
    finish();
    await delay(30);
    assert.equal(popup.destination, undefined, "leaving the pool must discard late response");
    console.log("PASS: compiled session-only change-email entry, pickup new window, private URL, popup-blocked/error feedback, protocol validation and unmount cancellation");
  } finally { dom.window.close(); }
}
