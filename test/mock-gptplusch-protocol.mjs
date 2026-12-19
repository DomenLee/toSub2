import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
try {
  const email = option("--email");
  if (email.startsWith("scrap-send")) {
    for (const expectedPhone of ["+60123456789", "+60199999991", "+60199999992"]) {
      const phone = await rl.question("Phone number, E.164 format (p=quit): ");
      assert.equal(phone, expectedPhone);
      console.log(`[warn] Could not send SMS to ${phone}: SMS send failed`);
    }
    assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), "+60123456789");
  } else if (email.startsWith("cs-multi-switch")) {
    for (const expectedPhone of ["+60123456789", "+60199999991", "+60199999992"]) {
      const phone = await rl.question("Phone number, E.164 format (p=quit): ");
      assert.equal(phone, expectedPhone);
      console.log(`[warn] Could not send SMS to ${phone}: SMS send failed`);
    }
    assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), "+60199999993");
  } else if (email.startsWith("cs-exhaust")) {
    assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), "+60123456789");
    console.log("[warn] Could not send SMS to +60123456789: SMS send failed");
    assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), "+60123456789");
  } else {
    assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), "+60123456789");
    if (email.startsWith("send-failure")) {
      console.log("[warn] Could not send SMS to +60123456789: SMS send failed");
      assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), "+60199999999");
    }
  }
  let otp = await rl.question("Phone OTP (r=resend, p=change phone, q=quit): ");
  if (email.startsWith("otp-invalid")) {
    assert.equal(otp, "654321");
    console.log("[warn] Phone OTP validation failed: Invalid code");
    otp = await rl.question("Phone OTP (r=resend, p=change phone, q=quit): ");
  }
  if (email.startsWith("scrap-timeout")) {
    for (const expectedPhone of ["+60199999991", "+60199999992", "+60123456789"]) {
      assert.equal(otp, "p");
      assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), expectedPhone);
      otp = await rl.question("Phone OTP (r=resend, p=change phone, q=quit): ");
    }
  } else if (otp === "p") {
    assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), "+60199999999");
    otp = await rl.question("Phone OTP (r=resend, p=change phone, q=quit): ");
  }
  assert.equal(otp, "654321");
  console.log("[ok] Phone OTP validated");
  const output = option("--sub2api-out");
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, JSON.stringify({
    type: "sub2api-data", version: 1, accounts: [{
      name: email, platform: "openai", type: "oauth",
      credentials: { email, access_token: "fixture-access", refresh_token: "fixture-refresh", chatgpt_account_id: "fixture-workspace" },
    }],
  }));
  console.log(`[ok] Saved sub2api import: ${output}`);
} finally { rl.close(); }
