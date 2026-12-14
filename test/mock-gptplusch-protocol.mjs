import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
try {
  assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), "+60123456789");
  if (option("--email").startsWith("send-failure")) {
    console.log("[warn] Could not send SMS to +60123456789: SMS send failed");
    assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), "+60199999999");
  }
  let otp = await rl.question("Phone OTP (r=resend, p=change phone, q=quit): ");
  if (otp === "p") {
    assert.equal(await rl.question("Phone number, E.164 format (p=quit): "), "+60199999999");
    otp = await rl.question("Phone OTP (r=resend, p=change phone, q=quit): ");
  }
  assert.equal(otp, "654321");
  console.log("[ok] Phone OTP validated");
  const output = option("--sub2api-out");
  const email = option("--email");
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, JSON.stringify({
    type: "sub2api-data", version: 1, accounts: [{
      name: email, platform: "openai", type: "oauth",
      credentials: { email, access_token: "fixture-access", refresh_token: "fixture-refresh", chatgpt_account_id: "fixture-workspace" },
    }],
  }));
  console.log(`[ok] Saved sub2api import: ${output}`);
} finally { rl.close(); }
