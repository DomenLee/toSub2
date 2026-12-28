import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

export async function testUpdateAccountUI(directory) {
  const assets = path.join(directory, "web/dist/assets");
  const bundle = path.join(assets, (await fs.readdir(assets)).find((name) => name.endsWith(".js")));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://console.example.invalid", runScripts: "outside-only", pretendToBeVisual: true,
  });
  const document = dom.window.document;
  dom.window.Response = Response;
  const job = {
    id: "33333333-3333-4333-8333-333333333333",
    email: "insects_rafters.8y@icloud.com",
    status: "completed",
    canChangeEmail: true,
    createdAt: new Date().toISOString(),
  };
  const updates = [];
  dom.window.fetch = async (endpoint, options = {}) => {
    let result = {};
    if (endpoint === "/api/auth/session") result = { username: "admin", token: "FIXTURE", expiresIn: 1800000 };
    else if (endpoint === "/api/bootstrap") result = { token: "FIXTURE", features: { emailChange: true, bulkActions: true } };
    else if (endpoint === "/api/email-pool") result = { available: 2, availableTemp: 2, availableLong: 0, items: [] };
    else if (endpoint === "/api/jobs/query" || String(endpoint).startsWith("/api/jobs?")) {
      result = {
        jobs: [job], selection: [job], stats: { active: 1 }, pagination: { page: 1, totalPages: 1, total: 1 },
      };
    } else if (endpoint === "/api/auto-sync") result = { items: [], repair: { enabled: false } };
    else if (String(endpoint).endsWith("/credentials")) {
      result = {
        email: job.email,
        password: "OldPassword#1",
        totpSecret: "JBSWY3DPEHPK3PXP",
        mailApiUrl: "https://api.icmail.pro/api/free/v4/getcode?id=insects_rafters.8y@icloud.com",
        mailRequestBody: "",
      };
    } else if (String(endpoint).endsWith("/update-account")) {
      const payload = JSON.parse(options.body);
      updates.push(payload);
      job.emailRenamedFrom = job.email;
      job.email = payload.email;
      result = { job: { ...job }, emailChanged: true, remoteUpdated: false, remotePending: false };
    }
    return new Response(JSON.stringify(result), { status: 200 });
  };
  const until = async (read) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const result = read();
      if (result) return result;
      await delay(20);
    }
    throw new Error(`update account UI timeout: ${document.body.textContent}`);
  };
  const fillInput = (input, value) => {
    const proto = input.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  try {
    dom.window.eval(await fs.readFile(bundle, "utf8"));
    (await until(() => document.querySelector(".update-account-button"))).click();
    const dialog = await until(() => document.querySelector('[role="dialog"][aria-label="更新账号"]'));
    await until(() => dialog.querySelector("#update-account-password")?.value === "OldPassword#1");
    assert.equal(dialog.querySelector("#update-account-email").value, "insects_rafters.8y@icloud.com");
    assert.equal(dialog.querySelector("#update-account-totp").value, "JBSWY3DPEHPK3PXP");

    // Quick-paste upstream rebind snippet
    const pasteArea = dialog.querySelector("#update-account-paste");
    fillInput(pasteArea, [
      "账号：qualms_martens.9g@icloud.com",
      "密码：io#nTvS$o8WtY81n",
      "2FA 密钥：XJKKECUQAUC3MPCEOFXSKG322BIYMPFF",
    ].join("\n"));
    const applyBtn = [...dialog.querySelectorAll("button")].find((btn) => btn.textContent.includes("识别并填入下方"));
    applyBtn.click();
    await until(() => dialog.querySelector("#update-account-email").value === "qualms_martens.9g@icloud.com");
    assert.equal(dialog.querySelector("#update-account-password").value, "io#nTvS$o8WtY81n");
    assert.equal(dialog.querySelector("#update-account-totp").value, "XJKKECUQAUC3MPCEOFXSKG322BIYMPFF");
    // Mail URL id parameter is automatically updated to the new email, and remains manually editable
    assert.equal(
      dialog.querySelector("#update-account-mail-url").value,
      "https://api.icmail.pro/api/free/v4/getcode?id=qualms_martens.9g@icloud.com",
    );

    // Verify manual edit of email also syncs the getcode id parameter, and manual edit of mail URL still works
    fillInput(dialog.querySelector("#update-account-email"), "manual_edit@icloud.com");
    await until(() => dialog.querySelector("#update-account-mail-url").value === "https://api.icmail.pro/api/free/v4/getcode?id=manual_edit@icloud.com");
    fillInput(dialog.querySelector("#update-account-email"), "qualms_martens.9g@icloud.com");
    await until(() => dialog.querySelector("#update-account-mail-url").value === "https://api.icmail.pro/api/free/v4/getcode?id=qualms_martens.9g@icloud.com");
    fillInput(dialog.querySelector("#update-account-mail-url"), "https://api.icmail.pro/api/free/v4/getcode?id=qualms_martens.9g@icloud.com&custom=1");
    assert.equal(
      dialog.querySelector("#update-account-mail-url").value,
      "https://api.icmail.pro/api/free/v4/getcode?id=qualms_martens.9g@icloud.com&custom=1",
    );
    fillInput(dialog.querySelector("#update-account-mail-url"), "https://api.icmail.pro/api/free/v4/getcode?id=qualms_martens.9g@icloud.com");
    dialog.querySelector('button[type="submit"]').click();
    await until(() => updates.length === 1);
    assert.deepEqual(updates[0], {
      email: "qualms_martens.9g@icloud.com",
      password: "io#nTvS$o8WtY81n",
      totpSecret: "XJKKECUQAUC3MPCEOFXSKG322BIYMPFF",
      mailApiUrl: "https://api.icmail.pro/api/free/v4/getcode?id=qualms_martens.9g@icloud.com",
    });
    await until(() => !document.querySelector('[role="dialog"][aria-label="更新账号"]'));
    await until(() => document.body.textContent.includes("qualms_martens.9g@icloud.com"));

    // Verify top bulk actions bar shows "换绑邮箱" when an eligible job is selected
    const selectCheckbox = await until(() => document.querySelector('tbody input[type="checkbox"]'));
    selectCheckbox.click();
    const bulkChangeBtn = await until(() => [...document.querySelectorAll(".bulk-actions button")].find((btn) => btn.textContent.includes("换绑邮箱")));
    bulkChangeBtn.click();
    const bulkDialog = await until(() => document.querySelector('[role="dialog"][aria-label="批量换绑邮箱"]'));
    assert.ok(bulkDialog.textContent.includes("跳过已换绑邮箱的账号（1 个）"));
    console.log("PASS: compiled update-account dialog loads credentials, parses pasted rebind info, saves updates, and top bulk change-email works");
  } finally {
    dom.window.close();
  }
}
