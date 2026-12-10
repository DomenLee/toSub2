#!/usr/bin/env node
import fs from "node:fs/promises";
import readline from "node:readline/promises";

const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : "";
};

const email = valueAfter("--email");
if (args.includes("--change-email")) {
  const nextEmail = String(process.env.CHATGPT_NEW_EMAIL || "");
  const mailUrl = String(process.env.CHATGPT_NEW_MAIL_API_URL || "");
  if (!nextEmail) process.exit(2);
  if (process.env.TOSUB2_MOCK_LOGIN_OTP === "1") {
    console.log("Email OTP (r=resend, q=quit):");
    const code = await new Promise((resolve) => {
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buffer += chunk;
        if (buffer.includes("\n")) resolve(buffer.trim());
      });
    });
    if (!/^\d{6}$/.test(code)) process.exit(3);
  }
  if (nextEmail.startsWith("fail@")) {
    console.log("[email-change-failed] status=email_already_linked");
    process.exit(1);
  }
  console.log("[email-change] eligibility");
  if (!mailUrl) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      let state = "waiting";
      while (true) {
        process.stdout.write("[email-change-");
        await new Promise((resolve) => setTimeout(resolve, 30));
        const answer = await rl.question(`otp] state=${state} New email OTP (6 digits, q=quit): `);
        if (answer === "048219") break;
        state = "rejected";
      }
    } finally {
      rl.close();
    }
  } else {
    console.log("[email-change] waiting-otp");
  }
  await fs.writeFile(valueAfter("--email-change-result"), `${JSON.stringify({
    version: 1,
    old_email: email,
    new_email: nextEmail,
    ...(!mailUrl ? { manual_otp: true } : {}),
    changed_at: new Date().toISOString(),
  })}\n`, { mode: 0o600 });
  console.log("[email-change-changed]");
  process.exit(0);
}

const output = valueAfter("--sub2api-out");
if (output) {
  await fs.mkdir(output.split("/").slice(0, -1).join("/") || ".", { recursive: true });
  await fs.writeFile(output, `${JSON.stringify({
    type: "sub2api-data",
    accounts: [{
      name: email,
      platform: "openai",
      type: "oauth",
      credentials: { email, access_token: "token", refresh_token: "refresh" },
    }],
  })}\n`);
  console.log(`[ok] Saved sub2api import: ${output}`);
}
