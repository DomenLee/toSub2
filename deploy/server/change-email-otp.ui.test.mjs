import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

export async function testManualChangeUI(directory) {
  const assets = path.join(directory, "web/dist/assets");
  const bundle = path.join(assets, (await fs.readdir(assets)).find((name) => name.endsWith(".js")));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://console.example.invalid", runScripts: "outside-only", pretendToBeVisual: true,
  });
  const document = dom.window.document;
  dom.window.Response = Response;
  const job = {
    id: "22222222-2222-4222-8222-222222222222", email: "source@example.invalid",
    status: "completed", canChangeEmail: true, createdAt: new Date().toISOString(),
  };
  const starts = [];
  const codes = [];
  dom.window.fetch = async (endpoint, options = {}) => {
    let result = {};
    if (endpoint === "/api/auth/session") result = { username: "admin", token: "FIXTURE", expiresIn: 1800000 };
    else if (endpoint === "/api/bootstrap") result = { token: "FIXTURE", features: { emailChange: true } };
    else if (endpoint === "/api/email-pool") result = { available: 2, items: [] };
    else if (endpoint === "/api/jobs/query" || String(endpoint).startsWith("/api/jobs?")) result = {
      jobs: [job], selection: [job], stats: { active: 1 }, pagination: { page: 1, totalPages: 1, total: 1 },
    };
    else if (endpoint === "/api/auto-sync") result = { items: [], repair: { enabled: false } };
    else if (String(endpoint).endsWith("/change-email")) {
      starts.push(JSON.parse(options.body));
      Object.assign(job, {
        status: "change_email_otp", canChangeEmail: false, canResumeEmailChange: true,
        pendingNewEmail: "custom@example.invalid", prompt: "已向新邮箱发码，请填写收到的 6 位换绑验证码",
      });
    } else if (String(endpoint).endsWith("/input")) {
      codes.push(JSON.parse(options.body));
      job.emailChangeError = "custom@example.invalid：验证码未通过，请核对后重新输入";
    }
    return new Response(JSON.stringify(result), { status: 200 });
  };
  const until = async (read) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const result = read();
      if (result) return result;
      await delay(20);
    }
    throw new Error(`manual change UI timeout: ${document.body.textContent}`);
  };
  const fill = (input, value) => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  try {
    dom.window.eval(await fs.readFile(bundle, "utf8"));
    (await until(() => document.querySelector(".change-email-button"))).click();
    const dialog = await until(() => document.querySelector('[role="dialog"][aria-label="换绑邮箱"]'));
    const option = (name) => [...dialog.querySelectorAll(".change-email-mode label")]
      .find((label) => label.textContent.includes(name))?.querySelector("input");
    const pool = await until(() => {
      const input = option("从邮箱池自动分配");
      return input?.checked && !input.disabled && input;
    });
    assert.equal(dialog.querySelector("#change-email-input").disabled, true);
    option("使用取码地址").click();
    const input = dialog.querySelector("#change-email-input");
    fill(input, "custom@example.invalid");
    const start = dialog.querySelector('button[type="submit"]');
    assert.equal(start.disabled, true, "automatic custom mode still requires a mailbox URL");
    fill(dialog.querySelector("#change-mail-url"), "https://mail.example.invalid/latest");
    await until(() => !start.disabled);
    option("手动输入验证码").click();
    assert.ok(!pool.checked && !dialog.querySelector("#change-mail-url"));
    assert.equal(start.disabled, false);
    start.click();
    await until(() => starts.length === 1);
    assert.deepEqual(starts[0], {
      usePool: false, newEmail: "custom@example.invalid", mailApiUrl: "", mailRequestBody: "", proxyUrl: "",
    });
    const code = await until(() => document.querySelector('[aria-label="6 位新邮箱换绑验证码"]'));
    assert.match(document.querySelector(".step-cell").textContent, /custom@example.invalid/);
    assert.ok(document.querySelector('[title="取消任务"]'));
    assert.doesNotMatch(document.querySelector(".inline-entry").textContent, /重发/);
    fill(code, "048219");
    (await until(() => {
      if (code.value !== "048219") fill(code, "048219");
      const button = document.querySelector('[title="提交换绑验证码"]');
      return button && !button.disabled && button;
    })).click();
    await until(() => codes.length === 1);
    assert.deepEqual(codes[0], { action: "change_email_otp", value: "048219" });
    const error = await until(() => document.querySelector('.step-cell [role="alert"]'));
    assert.match(error.textContent, /custom@example.invalid.*重新输入/);
    console.log("PASS: compiled custom email dialog preserves automatic options and exposes manual verification with row errors");
  } finally { dom.window.close(); }
}
