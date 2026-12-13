import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

export async function testGptpluschSmsUI(directory) {
  const assets = path.join(directory, "web/dist/assets");
  const bundle = (await fs.readdir(assets)).find(name => name.endsWith(".js"));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://console.example.invalid", runScripts: "outside-only", pretendToBeVisual: true,
  });
  dom.window.Response = Response;
  const document = dom.window.document;
  const job = {
    id: "11111111-1111-4111-8111-111111111111", email: "cdk@example.invalid",
    status: "phone", smsStatus: "idle", createdAt: new Date().toISOString(), attempt: 1,
  };
  const submissions = [];
  let succeed = false;
  dom.window.fetch = async (endpoint, options = {}) => {
    let data = {};
    if (endpoint === "/api/auth/session") data = { username: "admin", token: "FIXTURE", expiresIn: 1800000 };
    else if (endpoint === "/api/bootstrap") data = { token: "FIXTURE", features: { gptpluschSmsAutomatic: true } };
    else if (endpoint === "/api/jobs/query" || String(endpoint).startsWith("/api/jobs?")) data = {
      jobs: [job], stats: { active: 1, waiting: 1 }, pagination: { page: 1, totalPages: 1, total: 1 },
    };
    else if (endpoint === "/api/auto-sync") data = { items: [], repair: { enabled: false } };
    else if (String(endpoint).endsWith("/sms-number")) {
      submissions.push(JSON.parse(options.body));
      if (!succeed) return new Response(JSON.stringify({ error: "CDK 验证请求失败，请核对平台状态" }), { status: 502 });
      job.smsStatus = "requesting";
      return new Response(JSON.stringify({ job }), { status: 202 });
    } else if (String(endpoint).endsWith("/input")) throw new Error("manual phone input must not be used");
    return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
  };
  async function until(check) {
    for (let attempt = 0; attempt < 250; attempt++) {
      if (check()) return;
      await delay(25);
    }
    throw new Error(`gptplusch UI timed out: ${document.body.textContent}`);
  }
  const input = () => document.querySelector('[aria-label="cdk@example.invalid 的 gptplusch CDK"]');
  const button = () => document.querySelector(".platform-number-button");
  try {
    dom.window.eval(await fs.readFile(path.join(assets, bundle), "utf8"));
    await until(input);
    assert.equal(input().type, "password");
    assert.equal(button().disabled, true);
    assert.equal(document.querySelectorAll(".inline-entry input").length, 1, "only CDK input, no manual phone field");
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
    setValue.call(input(), "fixture-cdk-private");
    input().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await until(() => !button().disabled);
    button().click();
    await until(() => document.querySelector('.step-cell .row-error[role="alert"]'));
    assert.deepEqual(submissions, [{ cdk: "fixture-cdk-private" }]);
    assert.match(document.querySelector('.step-cell .row-error[role="alert"]').textContent, /cdk@example.invalid.*失败.*核对.*重试/);
    assert.equal(input().value, "fixture-cdk-private", "a request failure preserves the user's input");
    succeed = true;
    input().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await until(() => submissions.length === 2 && (!input() || input().value === ""));
    for (const storage of [dom.window.localStorage, dom.window.sessionStorage]) {
      for (let index = 0; index < storage.length; index++) {
        assert.ok(!storage.getItem(storage.key(index)).includes("fixture-cdk-private"), "CDK must not be persisted");
      }
    }
    await until(() => !input());
    assert.equal(button(), null, "no duplicate submit while acquiring number");
    job.status = "phone_otp";
    job.smsStatus = "waiting_sms";
    job.smsProviderName = "gptplusch";
    job.currentPhone = "+60123456789";
    await until(() => document.querySelector('.sms-status[role="status"]')?.textContent.includes("等待短信"));
    assert.equal(document.querySelector(".inline-entry input"), null, "SMS code is submitted automatically");
    job.smsStatus = "error";
    job.smsError = "号码已过期，请到平台核对后取消并重新授权";
    await until(() => document.querySelector('.sms-status[role="alert"]'));
    assert.match(document.querySelector('.sms-status[role="alert"]').textContent, /cdk@example.invalid.*过期.*重新授权/);
    for (const error of ["gptplusch：暂无可用号码，请到平台核对后重试", "gptplusch：gptplusch：本次结果未确认，请到平台核对（排查编号：11111111-1111-4111-8111-111111111111）"]) {
      job.smsError = error;
      const message = error.replace(/^(gptplusch：)+/, "");
      await until(() => document.querySelector('.sms-status[role="alert"]')?.textContent.includes(message));
      const text = document.querySelector('.sms-status[role="alert"]').textContent;
      assert.equal(text.split("gptplusch：").length - 1, 1, "provider appears once, including restored legacy errors");
      assert.ok(text.includes(job.email), "error identifies the affected account");
    }
    console.log("PASS: gptplusch compiled UI CDK input, automatic binding request, local errors, pending guard, no credential storage and automatic SMS status");
  } finally { dom.window.close(); }
}
