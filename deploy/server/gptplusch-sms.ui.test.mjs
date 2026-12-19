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
  dom.window.Blob = Blob;
  const copiedTexts = [];
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async value => { copiedTexts.push(value); },
    },
  });
  const exportedBlobs = [];
  const downloads = [];
  dom.window.URL.createObjectURL = blob => {
    exportedBlobs.push(blob);
    return `blob:mock-${exportedBlobs.length}`;
  };
  dom.window.URL.revokeObjectURL = () => {};
  const originalAnchorClick = dom.window.HTMLAnchorElement.prototype.click;
  dom.window.HTMLAnchorElement.prototype.click = function () {
    if (this.download) downloads.push({ filename: this.download, href: this.href });
    else originalAnchorClick.call(this);
  };
  const document = dom.window.document;
  const job = {
    id: "11111111-1111-4111-8111-111111111111", email: "cdk@example.invalid",
    status: "phone", smsStatus: "pool_empty", createdAt: new Date().toISOString(), attempt: 1,
  };
  const submissions = [];
  let switches = 0;
  const poolImports = [];
  const poolExtracts = [];
  let failPoolRead = false;
  let refreshes = 0;
  let succeed = false;
  dom.window.fetch = async (endpoint, options = {}) => {
    let data = {};
    if (endpoint === "/api/auth/session") data = { username: "admin", token: "FIXTURE", expiresIn: 1800000 };
    else if (endpoint === "/api/bootstrap") data = { token: "FIXTURE", features: { gptpluschSmsAutomatic: true, smsCdkPool: true, emailChange: true } };
    else if (endpoint === "/api/jobs/query" || String(endpoint).startsWith("/api/jobs?")) { refreshes++; data = {
      jobs: [job], stats: { active: 1, waiting: 1 }, pagination: { page: 1, totalPages: 1, total: 1 },
    }; }
    else if (endpoint === "/api/sms-pool") {
      if (failPoolRead) return new Response(JSON.stringify({ error: "HTTP 502" }), { status: 502 });
      data = { available: 1, items: [
        { id: "fixture", cdk: "CS-FULL-ABCD", tail: "ABCD", status: "available" },
        { id: "pending", cdk: "CS-FULL-1234", tail: "1234", status: "review", email: "sample@example.invalid", updatedAt: "2026-12-14T03:29:00Z" },
        { id: "broken", cdk: "CS-FULL-DEAD", tail: "DEAD", status: "scrapped", email: "broken@example.invalid", updatedAt: "2026-12-14T03:30:00Z" },
      ] };
    }
    else if (endpoint === "/api/sms-pool/import") {
      poolImports.push(JSON.parse(options.body));
      data = { available: 1, added: 1, duplicate: 0, errors: [{ line: 2, error: "卡密格式无效，请检查该行" }], items: [{ id: "fixture", cdk: "CS-PRIVATE-ABCD", tail: "ABCD", status: "available" }] };
    }
    else if (endpoint === "/api/sms-pool/delete") {
      const { ids } = JSON.parse(options.body);
      data = { available: 0, deleted: ids.length, skippedAssigned: 0, items: [] };
    }
    else if (endpoint === "/api/sms-pool/extract") {
      const body = JSON.parse(options.body);
      poolExtracts.push(body);
      data = {
        available: 0,
        count: 1,
        mode: body.mode || "mark_used",
        extracted: ["CS-FULL-ABCD"],
        items: [
          { id: "fixture", cdk: "CS-FULL-ABCD", tail: "ABCD", status: "used", email: "手动提取", updatedAt: "2026-12-15T15:00:00Z" },
          { id: "pending", cdk: "CS-FULL-1234", tail: "1234", status: "review", email: "sample@example.invalid", updatedAt: "2026-12-14T03:29:00Z" },
        ],
      };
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
  const input = () => document.querySelector('[aria-label="cdk@example.invalid 的接码 CDK"]');
  const button = () => document.querySelector(".platform-number-button");
  try {
    dom.window.eval(await fs.readFile(path.join(assets, bundle), "utf8"));
    await until(input);
    assert.equal(input().type, "text");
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
    job.smsStatus = "retrying";
    job.smsSessionRetained = true;
    job.smsNextRetryAt = Date.now() + 30000;
    await until(() => document.querySelector(".sms-status")?.textContent.includes("原 CDK 会话已保留"));
    assert.equal(input(), null, "transient failure keeps card ownership and hides new CDK input");
    assert.ok(!document.body.textContent.includes("重试从 CDK 池取卡"));
    job.smsStatus = "error";
    job.smsError = "平台状态待核对";
    await until(() => document.body.textContent.includes("原 CDK 会话已保留，请按上方提示核对状态"));
    assert.ok(!document.body.textContent.includes("重试从 CDK 池取卡"));
    job.smsError = null;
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
    job.smsAttempt = 2;
    job.smsRemainingSwitches = 4;
    await until(() => document.querySelector('.sms-status[role="status"]')?.textContent.includes("等待短信"));
    assert.ok(document.querySelector(".phone-target")?.textContent.includes("第 2 个号，剩余 4 次换号"), "displays attempt and remaining switches");
    job.smsStatus = "switch_cooldown";
    job.smsNextRetryAt = Date.now() + 45000;
    await until(() => document.querySelector(".sms-status")?.textContent.includes("换号冷却中"));
    assert.match(document.querySelector(".sms-status").textContent, /秒后自动换号/);
    job.smsStatus = "waiting_sms";
    job.smsNextRetryAt = null;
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
      assert.ok(!text.toLowerCase().includes("gptplusch"), "visible alert strips gptplusch branding, including restored legacy errors");
      assert.ok(text.includes(job.email), "error identifies the affected account");
    }
    job.smsCanSwitch = true;
    job.smsError = "等待短信超时，可使用原 CDK 换号继续";
    const findButton = label => [...document.querySelectorAll("button")].find(button => button.textContent === label);
    await until(() => findButton("换号继续（原 CDK）"));
    findButton("换号继续（原 CDK）").click();
    await until(() => switches === 1 && document.querySelector(".sms-status")?.textContent.includes("自动换号"));
    assert.equal(input(), null);
    job.smsStatus = "error";
    job.smsRecoverSwitch = true;
    await until(() => findButton("查询换号结果"));
    findButton("查询换号结果").click();
    await until(() => switches === 2);
    assert.equal(submissions.length, 2, "switch must not submit a new CDK");
    assert.ok(findButton("更换 CDK"), "active phone task exposes replace-CDK action");
    const entry = findButton("接码 CDK 池");
    assert.ok(entry.closest("nav"));
    entry.click();
    await until(() => document.body.textContent.includes("CS-FULL-ABCD"));
    assert.equal(entry.getAttribute("aria-current"), "page");
    assert.equal(document.querySelector('[role="dialog"]'), null);
    const list = document.querySelector(".sms-pool-page");
    assert.equal(list.querySelectorAll("tbody tr").length, 1, "CDK pool defaults to available status filter");
    assert.match(list.querySelector("tbody").textContent, /CS-FULL-ABCD.*可用/);
    list.querySelector('[role="combobox"]').click();
    await until(() => list.querySelector('[role="option"]'));
    [...list.querySelectorAll('[role="option"]')].find(option => option.textContent === "全部状态").click();
    await until(() => list.querySelectorAll("tbody tr").length === 3);
    assert.match(list.textContent, /待核对.*sample@example.invalid.*2026-12-14 11:29/);
    assert.match(list.textContent, /已报废.*broken@example.invalid/);
    assert.match(document.querySelector(".sms-pool-heading").textContent, /已报废 1/);
    list.querySelector('[role="combobox"]').click();
    await until(() => list.querySelector('[role="option"]'));
    [...list.querySelectorAll('[role="option"]')].find(option => option.textContent === "已报废").click();
    await until(() => list.querySelectorAll("tbody tr").length === 1);
    assert.match(list.querySelector("tbody").textContent, /CS-FULL-DEAD.*已报废/);
    list.querySelector('[role="combobox"]').click();
    await until(() => list.querySelector('[role="option"]'));
    [...list.querySelectorAll('[role="option"]')].find(option => option.textContent === "全部状态").click();
    await until(() => list.querySelectorAll("tbody tr").length === 3);
    const searchCard = list.querySelector('input[type="search"]');
    fill(searchCard, "admin");
    assert.equal(searchCard.value, "");
    fill(searchCard, "abcd", "insertText");
    await until(() => list.querySelectorAll("tbody tr").length === 1);
    assert.match(list.textContent, /ABCD/);
    fill(searchCard, "sample", "insertText");
    await until(() => !list.textContent.includes("ABCD"));
    assert.match(list.textContent, /1234/);
    fill(searchCard, "");
    list.querySelector('[role="combobox"]').click();
    await until(() => list.querySelector('[role="option"]'));
    [...list.querySelectorAll('[role="option"]')].find(option => option.textContent === "待核对").click();
    await until(() => list.querySelectorAll("tbody tr").length === 1);
    assert.match(list.querySelector("tbody").textContent, /1234.*待核对/);
    failPoolRead = true;
    findButton("刷新卡池").click();
    await until(() => list.querySelector('[role="alert"]'));
    assert.match(list.textContent, /502.*上次读取/);
    assert.match(list.querySelector("tbody").textContent, /1234.*待核对/);
    failPoolRead = false;
    findButton("刷新卡池").click();
    await until(() => !list.querySelector('[role="alert"]') && !findButton("导入 CDK").disabled);
    findButton("导入 CDK").click();
    await until(() => document.querySelector("#sms-pool-import"));
    const area = document.querySelector("#sms-pool-import");
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(area, "CS-PRIVATE-ABCD\nbad card");
    area.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await until(() => !findButton("确认导入").disabled);
    findButton("确认导入").click();
    await until(() => poolImports.length === 1 && area.value === "");
    assert.match(document.querySelector('[role="dialog"]').textContent, /第 2 行.*检查/);
    [...document.querySelector('[role="dialog"]').querySelectorAll("button")].find(button => button.textContent === "关闭").click();
    await until(() => !document.querySelector("#sms-pool-import"));
    assert.ok(list.textContent.includes("CS-FULL-1234"), "unmasked CDK is visible in pool list");
    const checkboxes = [...list.querySelectorAll('tbody input[type="checkbox"]')];
    assert.ok(checkboxes.length >= 1, "pool rows expose batch selection checkboxes");
    checkboxes[0].click();
    await until(() => findButton("批量复制 (1)") && findButton("批量导出 (1)") && findButton("批量删除 (1)"));
    findButton("批量复制 (1)").click();
    await until(() => list.textContent.includes("已复制 1 张 CDK"));
    assert.equal(copiedTexts.at(-1), "CS-FULL-1234");
    findButton("批量导出 (1)").click();
    await until(() => list.textContent.includes("已导出 1 张 CDK"));
    assert.match(downloads.at(-1).filename, /^sms-cdk-pool-\d{8}-\d{6}\.txt$/);
    assert.equal(await exportedBlobs.at(-1).text(), "CS-FULL-1234");
    findButton("提取 CDK").click();
    await until(() => document.querySelector("#sms-pool-extract-count"));
    assert.equal(document.querySelector("#sms-pool-extract-count").value, "1");
    findButton("确认提取").click();
    await until(() => document.querySelector("#sms-pool-extract-output"));
    assert.equal(poolExtracts.length, 1);
    assert.deepEqual(poolExtracts[0], { count: 1, mode: "mark_used" });
    assert.equal(document.querySelector("#sms-pool-extract-output").value, "CS-FULL-ABCD");
    findButton("一键复制全部").click();
    await until(() => document.querySelector('[role="dialog"]').textContent.includes("已复制 1 张 CDK"));
    assert.equal(copiedTexts.at(-1), "CS-FULL-ABCD");
    findButton("下载 TXT").click();
    await until(() => document.querySelector('[role="dialog"]').textContent.includes("已下载 1 张 CDK"));
    assert.match(downloads.at(-1).filename, /^sms-cdk-extracted-\d{8}-\d{6}\.txt$/);
    assert.equal(await exportedBlobs.at(-1).text(), "CS-FULL-ABCD");
    [...document.querySelector('[role="dialog"]').querySelectorAll("button")].find(button => button.textContent === "关闭").click();
    await until(() => !document.querySelector('[role="dialog"]'));
    const nextCheckboxes = [...list.querySelectorAll('tbody input[type="checkbox"]')];
    if (!nextCheckboxes[0].checked) nextCheckboxes[0].click();
    await until(() => findButton("批量删除 (1)"));
    findButton("批量删除 (1)").click();
    await until(() => findButton("确认删除 (1)"));
    findButton("确认删除 (1)").click();
    await until(() => list.textContent.includes("已删除 1 张 CDK"));
    assert.ok(document.body.contains(list));
    assert.equal(entry.getAttribute("aria-current"), "page");
    assert.equal(poolImports.length, 1);
    console.log("PASS: CDK pool navigation, masked search, review filter, stale data on 502, import dialog and return to list");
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
