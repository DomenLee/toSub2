import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

export async function testSms688UI(directory) {
  const assets = path.join(directory, "web/dist/assets");
  const bundle = (await fs.readdir(assets)).find(name => name.endsWith(".js"));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://console.example.invalid", runScripts: "outside-only", pretendToBeVisual: true,
  });
  dom.window.Response = Response;
  const document = dom.window.document;
  const job = {
    id: "11111111-1111-4111-8111-111111111111", email: "sms688@example.invalid",
    status: "phone", smsStatus: "error", smsProviderName: "SMS688",
    smsError: "请管理员配置服务端 SMS688 API Key 后重启服务，再重试取号",
    createdAt: new Date().toISOString(), attempt: 1,
  };
  const submissions = [];
  dom.window.fetch = async (endpoint, options = {}) => {
    let data = {};
    if (endpoint === "/api/auth/session") data = { username: "admin", token: "FIXTURE", expiresIn: 1800000 };
    else if (endpoint === "/api/bootstrap") data = { token: "FIXTURE", features: { sms688Automatic: true } };
    else if (endpoint === "/api/jobs/query" || String(endpoint).startsWith("/api/jobs?")) data = {
      jobs: [job], stats: { active: 1, waiting: 1 }, pagination: { page: 1, totalPages: 1, total: 1 },
    };
    else if (endpoint === "/api/auto-sync") data = { items: [], repair: { enabled: false } };
    else if (String(endpoint).endsWith("/sms-number")) {
      submissions.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ error: "SMS688 暂时不可用" }), { status: 503 });
    } else if (String(endpoint).endsWith("/input")) throw new Error("manual phone submission must not be called");
    return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
  };
  async function until(check) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (check()) return;
      await delay(25);
    }
    throw new Error(`SMS688 UI condition timed out: ${document.body.textContent}`);
  }
  try {
    dom.window.eval(await fs.readFile(path.join(assets, bundle), "utf8"));
    await until(() => document.querySelector('[aria-label="SMS688 自动手机号验证"]'));
    assert.equal(document.querySelector(".inline-entry input"), null, "manual number input must be removed in automatic mode");
    assert.match(document.querySelector('.step-cell [role="alert"]').textContent, /sms688@example.invalid.*配置服务端/);
    document.querySelector(".platform-number-button").click();
    await until(() => document.querySelector('.step-cell .row-error[role="alert"]'));
    assert.deepEqual(submissions, [{}], "server owns provider selection and credentials");
    assert.match(document.querySelector('.step-cell .row-error[role="alert"]').textContent, /sms688@example.invalid.*不可用.*重试/);
    job.status = "phone_otp";
    job.smsStatus = "waiting_sms";
    job.smsError = null;
    await until(() => document.querySelector('.sms-status[role="status"]'));
    assert.equal(document.querySelector(".inline-entry input"), null, "manual SMS code input must also be removed");
    assert.equal(document.querySelector(".platform-number-button"), null);
    assert.match(document.querySelector('.sms-status[role="status"]').textContent, /等待短信/);
    console.log("PASS: SMS688 UI removes manual number/code input, reports account-specific errors and retries without exposing credentials");
  } finally {
    dom.window.close();
  }
}
