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
    status: "phone", smsStatus: "pool_empty", createdAt: new Date().toISOString(), attempt: 1,
  };
  const submissions = [];
  let switches = 0;
  const poolImports = [];
  let refreshes = 0;
  let succeed = false;
  dom.window.fetch = async (endpoint, options = {}) => {
    let data = {};
    if (endpoint === "/api/auth/session") data = { username: "admin", token: "FIXTURE", expiresIn: 1800000 };
    else if (endpoint === "/api/bootstrap") data = { token: "FIXTURE", features: { gptpluschSmsAutomatic: true, smsCdkPool: true, emailChange: true } };
    else if (endpoint === "/api/jobs/query" || String(endpoint).startsWith("/api/jobs?")) { refreshes++; data = {
      jobs: [job], stats: { active: 1, waiting: 1 }, pagination: { page: 1, totalPages: 1, total: 1 },
    }; }
    else if (endpoint === "/api/sms-pool") data = { available: 1, items: [{ id: "fixture", tail: "ABCD", status: "available" }] };
    else if (endpoint === "/api/sms-pool/import") {
      poolImports.push(JSON.parse(options.body));
      data = { available: 1, added: 1, duplicate: 0, errors: [{ line: 2, error: "卡密格式无效，请检查该行" }], items: [{ id: "fixture", tail: "ABCD", status: "available" }] };
    }
    else if (String(endpoint).endsWith("/sms-switch")) {
      switches++;
      assert.deepEqual(JSON.parse(options.body), { pool: true });
      job.smsStatus = "switching";
      job.smsCanSwitch = false;
      job.smsRecoverSwitch = false;
      job.smsError = null;
      data = { job };
    }
    else if (endpoint === "/api/email-pool") data = { items: [{ email: "pool@example.invalid", status: "available" }], available: 1 };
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
    const search = document.querySelector('[aria-label="搜索邮箱或任务编号"]');
    const fill = (field, value, inputType) => {
      setValue.call(field, value);
      field.dispatchEvent(inputType ? new dom.window.InputEvent("input", { bubbles: true, inputType, data: inputType === "insertReplacementText" ? null : value }) : new dom.window.Event("input", { bubbles: true }));
    };
    assert.equal(search.value, "");
    // Simulate password-manager fill, including while focused and after polling.
    search.focus();
    for (const type of [undefined, "insertReplacementText", undefined]) {
      const before = refreshes;
      fill(search, "admin", type);
      await until(() => refreshes > before);
      assert.equal(search.value, "", "autofill must not persist or start filtering");
      assert.ok(input(), "autofill must not hide the task waiting for a CDK");
    }
    assert.equal(search.autocomplete, "off");
    assert.equal(search.name, "task-filter");
    assert.equal(search.form.getAttribute("role"), "search");
    assert.ok(input().form && input().form !== search.form, "CDK must not share a form with search");
    const searchSubmit = new dom.window.Event("submit", { bubbles: true, cancelable: true });
    search.form.dispatchEvent(searchSubmit);
    assert.equal(searchSubmit.defaultPrevented, true);
    assert.equal(submissions.length, 0, "search Enter must not redeem a card");
    search.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "a", bubbles: true }));
    fill(search, "admin");
    await until(() => !input());
    assert.equal(search.value, "admin", "an intentional search for admin is allowed");
    fill(search, "");
    await until(input);
    fill(search, "no-match", "insertText");
    await until(() => !input());
    search.dispatchEvent(new dom.window.Event("paste", { bubbles: true }));
    fill(search, "cdk@example.invalid");
    await until(input);
    fill(search, "admin");
    assert.equal(search.value, "cdk@example.invalid", "autofill must preserve an existing user query");
    search.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true }));
    fill(search, "测试");
    await until(() => !input());
    search.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true }));
    fill(search, "");
    await until(input);

    setValue.call(input(), "fixture-cdk-private");
    input().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await until(() => !button().disabled);
    button().click();
    await until(() => document.querySelector('.step-cell .row-error[role="alert"]'));
    assert.deepEqual(submissions, [{ cdk: "fixture-cdk-private" }]);
    assert.match(document.querySelector('.step-cell .row-error[role="alert"]').textContent, /cdk@example.invalid.*失败.*核对.*重试/);
    assert.equal(input().value, "fixture-cdk-private", "a request failure preserves the user's input");
    succeed = true;
    input().form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await until(() => submissions.length === 2 && (!input() || input().value === ""));
    for (const storage of [dom.window.localStorage, dom.window.sessionStorage]) {
      for (let index = 0; index < storage.length; index++) {
        assert.ok(!storage.getItem(storage.key(index)).includes("fixture-cdk-private"), "CDK must not be persisted");
      }
    }
    await until(() => !input());
    assert.equal(button(), null, "no duplicate submit while acquiring number");
    job.smsStatus = "waiting_stock";
    job.smsNextRetryAt = Date.now() + 30000;
    await until(() => document.querySelector(".sms-status")?.textContent.includes("秒后自动重试"));
    assert.equal(input(), null, "shortage keeps the existing card and hides manual input");
    assert.ok([...document.querySelectorAll("button")].some(button => /取消/.test(button.textContent) || /取消/.test(button.title)));
    job.smsStatus = "pool_checking";
    await until(() => document.querySelector(".sms-status")?.textContent.includes("领取可用卡"));
    assert.equal(input(), null);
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
    job.smsCanSwitch = true;
    job.smsError = "等待短信超时，可使用原 CDK 换号继续";
    const findButton = label => [...document.querySelectorAll("button")].find(button => button.textContent === label);
    await until(() => findButton("换号继续（原 CDK）"));
    findButton("换号继续（原 CDK）").click();
    await until(() => switches === 1 && document.querySelector(".sms-status")?.textContent.includes("正在使用原 CDK"));
    assert.equal(input(), null);
    job.smsStatus = "error";
    job.smsRecoverSwitch = true;
    await until(() => findButton("查询换号结果"));
    findButton("查询换号结果").click();
    await until(() => switches === 2);
    assert.equal(submissions.length, 2, "switch must not submit a new CDK");
    findButton("接码 CDK 池").click();
    await until(() => document.querySelector("#sms-pool-import"));
    await until(() => document.body.textContent.includes("••••ABCD"));
    const area = document.querySelector("#sms-pool-import");
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(area, "CS-PRIVATE-ABCD\nbad card");
    area.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await until(() => !findButton("导入 CDK").disabled);
    findButton("导入 CDK").click();
    await until(() => poolImports.length === 1 && area.value === "");
    assert.match(document.querySelector('[role="dialog"]').textContent, /第 2 行.*检查/);
    assert.ok(!document.body.textContent.includes("CS-PRIVATE"));
    [...document.querySelector('[role="dialog"]').querySelectorAll("button")].find(button => button.textContent === "关闭").click();
    await until(() => !document.querySelector("#sms-pool-import"));
    [...document.querySelectorAll("nav button")].find(button => button.textContent.trim() === "邮箱池").click();
    const poolSearch = () => document.querySelector('[aria-label="搜索邮箱或换绑账号"]');
    await until(poolSearch);
    await until(() => document.body.textContent.includes("pool@example.invalid"));
    fill(poolSearch(), "admin");
    assert.equal(poolSearch().value, "");
    assert.ok(document.body.textContent.includes("pool@example.invalid"));
    fill(poolSearch(), "no-match", "insertText");
    await until(() => !document.body.textContent.includes("pool@example.invalid"));
    fill(poolSearch(), "");
    await until(() => document.body.textContent.includes("pool@example.invalid"));
    console.log("PASS: autofill rejected across polling, intentional typing/paste/IME/clear preserved, task/pool search and CDK forms isolated, SMS binding/error display, shortage countdown, same-card switch and encrypted pool import controls");
  } finally { dom.window.close(); }
}
