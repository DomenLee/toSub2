import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-web-session-"));

let scenario = "chunked";
let passwordVerifyCalls = 0;
let emailOtpValidateCalls = 0;
let changeEmailEligibilityCalls = 0;
let changeEmailBeginCalls = 0;

function validAccessToken() {
  const payload = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_reuse_workspace" },
  })).toString("base64url");
  return `header.${payload}.sig`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  await readBody(req);
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookieHeader = String(req.headers.cookie || "");

  if (req.method === "GET" && url.pathname === "/") {
    res.setHeader("set-cookie", [
      "__Host-next-auth.csrf-token=mock-csrf; Path=/",
      "oai-did=mock-device-id; Path=/",
    ]);
    if (scenario === "missing_account_id" && cookieHeader.includes("__Secure-next-auth.session-token.0=")) {
      const payload = Buffer.from(JSON.stringify({ sub: "user_only" })).toString("base64url");
      return sendText(res, 200, `<html><script>{"accessToken":"header.${payload}.sig"}</script></html>`, "text/html");
    }
    if ((scenario === "reuse_ok" || scenario === "reuse_reauth") && cookieHeader.includes("__Secure-next-auth.session-token.0=")) {
      return sendText(res, 200, `<html><script>{"accessToken":"${validAccessToken()}"}</script></html>`, "text/html");
    }
    return sendText(res, 200, "<html><body>ChatGPT Home</body></html>", "text/html");
  }
  if (req.method === "GET" && url.pathname === "/api/auth/providers") return sendJson(res, 200, {});
  if (req.method === "GET" && url.pathname === "/api/auth/csrf") return sendJson(res, 200, { csrfToken: "mock-csrf" });
  if (req.method === "GET" && url.pathname === "/api/auth/session") {
    return sendJson(res, 200, {});
  }
  if (req.method === "POST" && url.pathname === "/api/auth/signin/openai") {
    return sendJson(res, 200, { url: `${base}/log-in/password` });
  }
  if (req.method === "GET" && url.pathname === "/log-in/password") {
    return sendText(res, 200, "<html><title>Log in with password</title></html>", "text/html");
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/password/verify") {
    passwordVerifyCalls += 1;
    if (scenario === "no_session") {
      return sendJson(res, 200, { continue_url: `${base}/interstitial-check` });
    }
    if (scenario === "post_password_email_otp") {
      return sendJson(res, 200, { continue_url: `${base}/email-verification?auth_page=post-pwd` });
    }
    if (scenario === "redirect_email_otp") {
      return sendJson(res, 200, { continue_url: `${base}/post-login-redirect` });
    }
    return sendJson(res, 200, { continue_url: `${base}/web-callback` });
  }
  if (req.method === "GET" && url.pathname === "/post-login-redirect") {
    res.statusCode = 302;
    res.setHeader("location", `${base}/email-verification?auth_page=redirected`);
    return res.end();
  }
  if (req.method === "GET" && url.pathname === "/email-verification") {
    return sendText(res, 200, "<html><title>Check your inbox</title><body>Enter the code sent to your email</body></html>", "text/html");
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/email-otp/validate") {
    emailOtpValidateCalls += 1;
    return sendJson(res, 200, { continue_url: `${base}/web-callback` });
  }
  if (req.method === "GET" && url.pathname === "/interstitial-check") {
    return sendText(res, 200, "<html><title>Additional verification required</title><body>Verify your account</body></html>", "text/html");
  }
  if (req.method === "GET" && url.pathname === "/web-callback") {
    res.setHeader("set-cookie", [
      "__Secure-next-auth.session-token.0=fresh-chunk-zero; Path=/",
      "__Secure-next-auth.session-token.1=fresh-chunk-one; Path=/",
    ]);
    res.statusCode = 302;
    res.setHeader("location", `${base}/`);
    return res.end();
  }
  if (req.method === "GET" && url.pathname === "/backend-api/accounts/change_email/eligibility") {
    changeEmailEligibilityCalls += 1;
    if (scenario === "reuse_reauth" && cookieHeader.includes("stale-chunk-zero")) {
      return sendJson(res, 401, { error: "reauth_required" });
    }
    return sendJson(res, 200, { eligible: true });
  }
  if (req.method === "GET" && url.pathname === "/backend-api/accounts/mfa_info") {
    return sendJson(res, 200, { mfa_enabled_v2: false });
  }
  if (req.method === "POST" && url.pathname === "/backend-api/accounts/change_email/begin") {
    changeEmailBeginCalls += 1;
    return sendJson(res, 200, { success: true });
  }
  if (req.method === "POST" && url.pathname === "/backend-api/accounts/change_email/verify") {
    return sendJson(res, 200, { success: true });
  }
  if (req.method === "GET" && url.pathname === "/mail-otp") {
    return sendJson(res, 200, { code: "123456", id: "fresh-otp", received_at: new Date().toISOString() });
  }
  return sendJson(res, 404, { error: "not found" });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

try {
  // 1. Chunked __Secure-next-auth.session-token.0/.1 succeeds in --web-only --output-mode session
  scenario = "chunked";
  const chunkedOut = path.join(tempRoot, "chunked-session.json");
  const chunked = await runProtocol([
    "--email", "chunked@example.com",
    "--web-only",
    "--output-mode", "session",
    "--out", chunkedOut,
    "--checkpoint", path.join(tempRoot, "chunked.checkpoint.json"),
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
  ], { CHATGPT_LOGIN_PASSWORD: "local-test-password" });
  assert.equal(chunked.code, 0, chunked.output);
  assert.match(chunked.output, /\[ok\] ChatGPT web session cookie received/);
  assert.match(chunked.output, /\[ok\] Saved web session:/);
  const saved = JSON.parse(await fs.readFile(chunkedOut, "utf8"));
  assert.ok(saved.cookies.some((c) => c.name === "__Secure-next-auth.session-token.0"));

  // 2. Missing session cookie fails --web-only instead of falsely succeeding
  scenario = "no_session";
  const missingOut = path.join(tempRoot, "missing-session.json");
  const missingWeb = await runProtocol([
    "--email", "blocked@example.com",
    "--web-only",
    "--output-mode", "session",
    "--out", missingOut,
    "--checkpoint", path.join(tempRoot, "missing.checkpoint.json"),
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
  ], { CHATGPT_LOGIN_PASSWORD: "local-test-password" });
  assert.notEqual(missingWeb.code, 0, "web-only without session cookie must fail");
  assert.match(missingWeb.output, /CHATGPT_WEB_SESSION_MISSING/);
  assert.match(missingWeb.output, /\/interstitial-check/);
  await assert.rejects(fs.access(missingOut), "broken session file must not be written");

  // 3. --change-email reports web_session_missing when web login never got an access token
  const missingChange = await runProtocol([
    "--email", "blocked@example.com",
    "--change-email",
    "--email-change-result", path.join(tempRoot, "change-1.json"),
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
  ], {
    CHATGPT_LOGIN_PASSWORD: "local-test-password",
    CHATGPT_NEW_EMAIL: "next@example.com",
  });
  assert.notEqual(missingChange.code, 0, "change-email without web session must fail");
  assert.match(missingChange.output, /\[email-change-failed\] status=web_session_missing/);
  assert.match(missingChange.output, /EMAIL_CHANGE_web_session_missing/);
  assert.match(missingChange.output, /landed=.*\/interstitial-check/);

  // 4. --change-email reports missing_session when accessToken exists but lacks chatgpt_account_id
  scenario = "missing_account_id";
  const missingAccountId = await runProtocol([
    "--email", "no-workspace@example.com",
    "--change-email",
    "--email-change-result", path.join(tempRoot, "change-2.json"),
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
  ], {
    CHATGPT_LOGIN_PASSWORD: "local-test-password",
    CHATGPT_NEW_EMAIL: "next@example.com",
  });
  assert.notEqual(missingAccountId.code, 0, "change-email without workspace account_id must fail");
  assert.match(missingAccountId.output, /\[email-change-failed\] status=missing_session/);
  assert.match(missingAccountId.output, /EMAIL_CHANGE_missing_session/);
  assert.match(missingAccountId.output, /missing required field\(s\): account_id/);

  // 5. --change-email reuses a valid saved web session and its saved proxy without re-logging in
  scenario = "reuse_ok";
  passwordVerifyCalls = 0;
  changeEmailBeginCalls = 0;
  const savedWithProxy = JSON.parse(await fs.readFile(chunkedOut, "utf8"));
  savedWithProxy.proxy_url = "http://saved-sticky.example.invalid:8080";
  await fs.writeFile(chunkedOut, JSON.stringify(savedWithProxy));
  const reuseResultPath = path.join(tempRoot, "reuse-result.json");
  const reuseOutSessionPath = path.join(tempRoot, "reuse-session-out.json");
  const reused = await runProtocol([
    "--email", "chunked@example.com",
    "--change-email",
    "--email-change-result", reuseResultPath,
    "--email-change-session-in", chunkedOut,
    "--email-change-session-out", reuseOutSessionPath,
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
  ], {
    CHATGPT_PROXY_URL: "http://fresh-random.example.invalid:8080",
    CHATGPT_NEW_EMAIL: "reused-next@example.com",
    CHATGPT_NEW_MAIL_API_URL: `${baseUrl}/mail-otp`,
  });
  assert.equal(reused.code, 0, reused.output);
  assert.equal(passwordVerifyCalls, 0, "valid saved session must not trigger password login");
  assert.equal(changeEmailBeginCalls, 1);
  assert.match(reused.output, /Reusing saved session proxy for email change/);
  assert.match(reused.output, /Reusing saved ChatGPT web session/);
  assert.match(reused.output, /\[email-change-changed\]/);
  const updatedSession = JSON.parse(await fs.readFile(reuseOutSessionPath, "utf8"));
  assert.equal(updatedSession.email, "reused-next@example.com");
  assert.equal(updatedSession.proxy_url, "http://saved-sticky.example.invalid:8080/");

  // 6. --change-email falls back to fresh password login and fresh proxy when saved session returns reauth_required
  scenario = "reuse_reauth";
  passwordVerifyCalls = 0;
  changeEmailEligibilityCalls = 0;
  changeEmailBeginCalls = 0;
  const staleSessionPath = path.join(tempRoot, "stale-session.json");
  await fs.writeFile(staleSessionPath, JSON.stringify({
    version: 1,
    email: "stale@example.com",
    proxy_url: "http://stale-sticky.example.invalid:8080",
    cookies: [
      { name: "oai-did", value: "stale-did", domain: "127.0.0.1", path: "/" },
      { name: "__Secure-next-auth.session-token.0", value: "stale-chunk-zero", domain: "127.0.0.1", path: "/" },
    ],
  }));
  const fallbackResultPath = path.join(tempRoot, "fallback-result.json");
  const fallbackSessionOut = path.join(tempRoot, "fallback-session-out.json");
  const fallback = await runProtocol([
    "--email", "stale@example.com",
    "--change-email",
    "--email-change-result", fallbackResultPath,
    "--email-change-session-in", staleSessionPath,
    "--email-change-session-out", fallbackSessionOut,
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
  ], {
    CHATGPT_PROXY_URL: "http://fresh-random.example.invalid:8080",
    CHATGPT_LOGIN_PASSWORD: "local-test-password",
    CHATGPT_NEW_EMAIL: "fallback-next@example.com",
    CHATGPT_NEW_MAIL_API_URL: `${baseUrl}/mail-otp`,
  });
  assert.equal(fallback.code, 0, fallback.output);
  assert.equal(changeEmailEligibilityCalls, 2, "must try saved session first then retry after fresh login");
  assert.equal(passwordVerifyCalls, 1, "must fall back to password login once");
  assert.equal(changeEmailBeginCalls, 1);
  assert.match(fallback.output, /Saved web session could not be reused; falling back to fresh web password login/);
  assert.match(fallback.output, /\[email-change-changed\]/);
  const fallbackSaved = JSON.parse(await fs.readFile(fallbackSessionOut, "utf8"));
  assert.equal(fallbackSaved.email, "fallback-next@example.com");
  assert.equal(fallbackSaved.proxy_url, "http://fresh-random.example.invalid:8080/");
  assert.ok(fallbackSaved.cookies.some((c) => c.value === "fresh-chunk-zero"));

  // 7. Post-password /email-verification triggers Email OTP flow and completes session-only login
  scenario = "post_password_email_otp";
  passwordVerifyCalls = 0;
  emailOtpValidateCalls = 0;
  const postPwdOtpOut = path.join(tempRoot, "post-pwd-otp-session.json");
  const postPwdOtp = await runProtocol([
    "--email", "icloud-otp@example.com",
    "--web-only",
    "--output-mode", "session",
    "--out", postPwdOtpOut,
    "--checkpoint", path.join(tempRoot, "post-pwd-otp.checkpoint.json"),
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
  ], { CHATGPT_LOGIN_PASSWORD: "local-test-password" }, [
    { pattern: /Email OTP \(r=resend, q=quit\):/, value: "654321" },
  ]);
  assert.equal(postPwdOtp.code, 0, postPwdOtp.output);
  assert.equal(passwordVerifyCalls, 1);
  assert.equal(emailOtpValidateCalls, 1);
  assert.match(postPwdOtp.output, /Post-authentication email verification required/);
  assert.match(postPwdOtp.output, /\[3\/5\] Email OTP page reached\./);
  assert.match(postPwdOtp.output, /\[ok\] ChatGPT web session cookie received/);
  const postPwdSaved = JSON.parse(await fs.readFile(postPwdOtpOut, "utf8"));
  assert.ok(postPwdSaved.cookies.some((c) => c.name === "__Secure-next-auth.session-token.0"));

  // 8. Redirect landing on /email-verification after password also triggers Email OTP flow
  scenario = "redirect_email_otp";
  passwordVerifyCalls = 0;
  emailOtpValidateCalls = 0;
  const redirectOtpOut = path.join(tempRoot, "redirect-otp-session.json");
  const redirectOtp = await runProtocol([
    "--email", "icloud-redirect@example.com",
    "--web-only",
    "--output-mode", "session",
    "--out", redirectOtpOut,
    "--checkpoint", path.join(tempRoot, "redirect-otp.checkpoint.json"),
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
  ], { CHATGPT_LOGIN_PASSWORD: "local-test-password" }, [
    { pattern: /Email OTP \(r=resend, q=quit\):/, value: "654321" },
  ]);
  assert.equal(redirectOtp.code, 0, redirectOtp.output);
  assert.equal(passwordVerifyCalls, 1);
  assert.equal(emailOtpValidateCalls, 1);
  assert.match(redirectOtp.output, /\[ok\] Saved web session:/);

  console.log("PASS: web session cookie detection, saved session reuse, reauth fallback, post-auth email OTP, and change-email diagnostics");
} finally {
  server.close();
  await fs.rm(tempRoot, { recursive: true, force: true });
}

function runProtocol(args, extraEnv = {}, inputSteps = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(projectRoot, "src", "protocol-login.mjs"), ...args], {
      cwd: projectRoot,
      env: {
        ...process.env,
        NODE_ENV: "test",
        TOSUB2_TEST_SENTINEL_TOKEN: "mock-password-verify-challenge",
        TOSUB2_TEST_SENTINEL_SO_TOKEN: "mock-so-token",
        CHATGPT_LOGIN_PASSWORD: "",
        CHATGPT_TOTP_SECRET: "",
        CHATGPT_NEW_EMAIL: "",
        CHATGPT_NEW_MAIL_API_URL: "",
        CHATGPT_NEW_MAIL_REQUEST_BODY: "",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let stepIndex = 0;
    let interactionTail = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
      interactionTail = `${interactionTail}${chunk}`.slice(-4_000);
      const step = inputSteps[stepIndex];
      if (step?.pattern.test(interactionTail)) {
        child.stdin.write(`${step.value}\n`);
        stepIndex += 1;
        interactionTail = "";
      }
    });
    child.stderr.on("data", (chunk) => { output += chunk; });
    if (inputSteps.length === 0) child.stdin.end();
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code: code ?? 1, signal, output }));
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { data += chunk; });
    req.on("end", () => resolve(data));
  });
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(data));
}

function sendText(res, status, text, type = "text/plain") {
  res.statusCode = status;
  res.setHeader("content-type", type);
  res.end(text);
}
