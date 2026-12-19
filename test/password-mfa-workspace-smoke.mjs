import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-password-mfa-"));
const port = await findAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const outputPath = path.join(tempRoot, "sub2api-import-oauth.json");
const checkpointPath = path.join(tempRoot, "login-checkpoint.json");
const emailOutputPath = path.join(tempRoot, "email-sub2api-import-oauth.json");
const emailCheckpointPath = path.join(tempRoot, "email-login-checkpoint.json");
const skipOutputPath = path.join(tempRoot, "skip-sub2api-import-oauth.json");
const skipCheckpointPath = path.join(tempRoot, "skip-login-checkpoint.json");
const directOutputPath = path.join(tempRoot, "direct-sub2api-import-oauth.json");
const directCheckpointPath = path.join(tempRoot, "direct-login-checkpoint.json");
const totpResultPath = path.join(tempRoot, "totp-setup-result.json");
const mockServer = spawn(process.execPath, [
  path.join(projectRoot, "test", "mock-password-mfa-server.mjs"),
  String(port),
], {
  cwd: projectRoot,
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let serverLogs = "";
mockServer.stdout.setEncoding("utf8");
mockServer.stderr.setEncoding("utf8");
mockServer.stdout.on("data", (chunk) => { serverLogs = `${serverLogs}${chunk}`.slice(-20_000); });
mockServer.stderr.on("data", (chunk) => { serverLogs = `${serverLogs}${chunk}`.slice(-20_000); });
const serverExit = new Promise((resolve) => mockServer.once("exit", resolve));

try {
  await waitForServer();
  const login = await runNode([
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--email", "mfa-test@example.com",
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
    "--output-mode", "sub2api",
    "--sub2api-out", outputPath,
    "--checkpoint", checkpointPath,
    "--verbose",
  ], {
    CHATGPT_LOGIN_PASSWORD: "local-test-password",
    CHATGPT_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
  });

  assert.equal(login.code, 0, processFailure(login));
  assert.match(login.output, /\[ok\] Password accepted/);
  assert.match(login.output, /\[ok\] 2FA verification accepted/);
  assert.match(login.output, /\[web\] Select ChatGPT login workspace/);
  assert.match(login.output, /Saved sub2api import/);

  const state = await fetch(`${baseUrl}/__test/state`).then((response) => response.json());
  assert.equal(state.chatgptWorkspaceSelected, true);
  assert.equal(state.workspaceSelectionCount, 2);
  assert.equal(state.passwordVerifySentinelCount, 0, "test tokens should not call the legacy requirements endpoint");

  const exported = JSON.parse(await fs.readFile(outputPath, "utf8"));
  assert.equal(exported.type, "sub2api-data");
  assert.equal(exported.accounts?.[0]?.credentials?.email, "mfa-test@example.com");

  const emailLogin = await runNode([
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--email", "email-mfa@example.com",
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
    "--output-mode", "sub2api",
    "--sub2api-out", emailOutputPath,
    "--checkpoint", emailCheckpointPath,
    "--verbose",
  ], {
    CHATGPT_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
  }, [{ pattern: /Email OTP \(r=resend/, value: "123456" }]);

  assert.equal(emailLogin.code, 0, processFailure(emailLogin));
  assert.match(emailLogin.output, /Email OTP page reached/);
  assert.match(emailLogin.output, /\[ok\] 2FA verification accepted/);
  assert.match(emailLogin.output, /\[web\] Select ChatGPT login workspace/);

  const stateAfterEmailLogin = await fetch(`${baseUrl}/__test/state`).then((response) => response.json());
  assert.equal(stateAfterEmailLogin.chatgptWorkspaceSelected, true);
  assert.equal(stateAfterEmailLogin.workspaceSelectionCount, 4);

  const emailExport = JSON.parse(await fs.readFile(emailOutputPath, "utf8"));
  assert.equal(emailExport.accounts?.[0]?.credentials?.email, "email-mfa@example.com");
  const codexSavedSession = JSON.parse(await fs.readFile(path.join(path.dirname(emailOutputPath), "chatgpt-session.json"), "utf8"));
  assert.equal(codexSavedSession.version, 1);
  assert.equal(codexSavedSession.email, "email-mfa@example.com");
  assert.ok(Array.isArray(codexSavedSession.cookies) && codexSavedSession.cookies.length > 0);
  assert.equal(stateAfterEmailLogin.emailOtpValidationCount, 1);
  assert.equal(stateAfterEmailLogin.passwordVerifyCount, 0);
  assert.equal(stateAfterEmailLogin.passwordPageVisits, 0);

  const skipWorkspaceLogin = await runNode([
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--email", "skip-workspace@example.com",
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
    "--output-mode", "sub2api",
    "--sub2api-out", skipOutputPath,
    "--checkpoint", skipCheckpointPath,
    "--verbose",
  ], {
    CHATGPT_LOGIN_PASSWORD: "local-test-password",
    CHATGPT_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
  });

  assert.equal(skipWorkspaceLogin.code, 0, processFailure(skipWorkspaceLogin));
  assert.match(skipWorkspaceLogin.output, /\[web\] Workspace page did not include a selectable workspace; skipping selection\./);
  assert.match(skipWorkspaceLogin.output, /\[ok\] ChatGPT web session cookie received/);

  const stateAfterSkipWorkspace = await fetch(`${baseUrl}/__test/state`).then((response) => response.json());
  assert.equal(stateAfterSkipWorkspace.chatgptLoginComplete, true);
  assert.equal(stateAfterSkipWorkspace.chatgptWorkspaceSelected, false);
  assert.equal(stateAfterSkipWorkspace.workspaceSelectionCount, 5);

  const skipExport = JSON.parse(await fs.readFile(skipOutputPath, "utf8"));
  assert.equal(skipExport.accounts?.[0]?.credentials?.email, "skip-workspace@example.com");

  const directCodexCallback = await runNode([
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--email", "direct-codex-callback@example.com",
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
    "--output-mode", "sub2api",
    "--sub2api-out", directOutputPath,
    "--checkpoint", directCheckpointPath,
    "--verbose",
  ], {
    CHATGPT_LOGIN_PASSWORD: "local-test-password",
    CHATGPT_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
  });

  assert.equal(directCodexCallback.code, 0, processFailure(directCodexCallback));
  assert.match(directCodexCallback.output, /phone binding and workspace selection were not requested/);
  assert.doesNotMatch(directCodexCallback.output, /\[5\/5\] Select workspace/);

  const stateAfterDirectCallback = await fetch(`${baseUrl}/__test/state`).then((response) => response.json());
  assert.equal(stateAfterDirectCallback.chatgptWorkspaceSelected, true);
  assert.equal(stateAfterDirectCallback.workspaceSelectionCount, 6);

  const directExport = JSON.parse(await fs.readFile(directOutputPath, "utf8"));
  assert.equal(directExport.accounts?.[0]?.credentials?.email, "direct-codex-callback@example.com");

  const setupTotp = await runNode([
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--email", "setup-totp@example.com",
    "--setup-totp",
    "--totp-result", totpResultPath,
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
    "--verbose",
  ], {
    CHATGPT_LOGIN_PASSWORD: "local-test-password",
  });
  assert.equal(setupTotp.code, 0, processFailure(setupTotp));
  assert.match(setupTotp.output, /\[2fa-setup-ready\]/);
  assert.match(setupTotp.output, /Generated a current 6-digit activation code/);
  assert.doesNotMatch(setupTotp.output, /2FA setup OTP \(6 digits/);
  assert.match(setupTotp.output, /\[ok\] 2FA setup activated/);
  assert.match(setupTotp.output, /follow-up status check failed/);
  assert.doesNotMatch(setupTotp.output, /NB2W45DFOIZAQWER/);
  const setupResult = JSON.parse(await fs.readFile(totpResultPath, "utf8"));
  assert.equal(setupResult.secret, "NB2W45DFOIZAQWER");
  assert.equal(setupResult.activation_mode, "automatic");
  assert.equal(setupResult.activation_succeeded, true);

  const switchedOutputPath = path.join(tempRoot, "switched-sub2api-import-oauth.json");
  const switchedLogin = await runNode([
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--email", "switch-password@example.com",
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
    "--output-mode", "sub2api",
    "--sub2api-out", switchedOutputPath,
    "--checkpoint", path.join(tempRoot, "switched-login-checkpoint.json"),
  ], {
    CHATGPT_LOGIN_PASSWORD: "local-test-password",
    CHATGPT_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
  });
  assert.equal(switchedLogin.code, 0, processFailure(switchedLogin));
  assert.match(switchedLogin.output, /\[ok\] Password accepted/);
  assert.match(switchedLogin.output, /\[ok\] 2FA verification accepted/);
  assert.doesNotMatch(switchedLogin.output, /Email OTP page reached/);
  assertPasswordSwitch(await fetch(`${baseUrl}/__test/state`).then((response) => response.json()));
  const switchedExport = JSON.parse(await fs.readFile(switchedOutputPath, "utf8"));
  assert.equal(switchedExport.accounts?.[0]?.credentials?.email, "switch-password@example.com");

  for (const changeEmail of [false, true]) {
    const unavailableResultPath = path.join(tempRoot, `unavailable-${changeEmail}.json`);
    const before = await fetch(`${baseUrl}/__test/state`).then((response) => response.json());
    const unavailable = await runNode([
      path.join(projectRoot, "src", "protocol-login.mjs"),
      "--email", "switch-unavailable@example.com",
      "--chatgpt-base", baseUrl,
      "--auth-base", baseUrl,
      ...(changeEmail
        ? ["--change-email", "--email-change-result", unavailableResultPath]
        : ["--output-mode", "sub2api", "--sub2api-out", unavailableResultPath, "--checkpoint", path.join(tempRoot, "unavailable-checkpoint.json")]),
    ], {
      CHATGPT_LOGIN_PASSWORD: "local-test-password",
      CHATGPT_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
      CHATGPT_NEW_EMAIL: "next-box@example.com",
      CHATGPT_NEW_MAIL_API_URL: `${baseUrl}/mail-code`,
    });
    assert.equal(unavailable.code, 1, processFailure(unavailable));
    assert.match(unavailable.output, /WEB_PASSWORD_LOGIN_UNAVAILABLE/);
    assert.doesNotMatch(unavailable.output, /Email OTP page reached|Password accepted|\[email-change-ok\]/);
    const after = await fetch(`${baseUrl}/__test/state`).then((response) => response.json());
    assert.equal(after.passwordPageVisits, 1);
    assert.equal(after.passwordVerifyCount, 0);
    assert.equal(after.emailOtpValidationCount, 0);
    assert.equal(after.emailOtpResendCount, 0);
    assert.equal(after.authorizeContinueCount, 0);
    assert.equal(after.mfaVerificationCount, 0);
    assert.equal(after.emailChangeBeginCount, 0);
    assert.equal(after.oauthTokenRequests, before.oauthTokenRequests);
    await assert.rejects(fs.access(unavailableResultPath), { code: "ENOENT" });
  }

  const emailChangeResultPath = path.join(tempRoot, "email-change-result.json");
  const changedSessionPath = path.join(tempRoot, "changed-session.json");
  const tokenRequestsBeforeChange = (await fetch(`${baseUrl}/__test/state`).then((response) => response.json())).oauthTokenRequests;
  const emailChange = await runNode([
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--email", "switch-password@example.com",
    "--change-email",
    "--email-change-result", emailChangeResultPath,
    "--email-change-session-out", changedSessionPath,
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
    "--verbose",
  ], {
    CHATGPT_LOGIN_PASSWORD: "local-test-password",
    CHATGPT_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
    CHATGPT_NEW_EMAIL: "next-box@example.com",
    CHATGPT_NEW_MAIL_API_URL: `${baseUrl}/mail-code`,
  });
  assert.equal(emailChange.code, 0, processFailure(emailChange));
  assert.match(emailChange.output, /Web password login/);
  assert.match(emailChange.output, /Password accepted/);
  assert.match(emailChange.output, /\[email-change-changed\]/);
  assert.doesNotMatch(emailChange.output, /Email OTP/);
  assert.doesNotMatch(emailChange.output, /Start Codex OAuth/);
  const webLoginState = await fetch(`${baseUrl}/__test/state`).then((response) => response.json());
  assertPasswordSwitch(webLoginState);
  assert.equal(webLoginState.emailChangeBeginCount, 1);
  assert.equal(webLoginState.oauthTokenRequests, tokenRequestsBeforeChange);
  const emailChangeResult = JSON.parse(await fs.readFile(emailChangeResultPath, "utf8"));
  assert.equal(emailChangeResult.new_email, "next-box@example.com");
  const changedSession = JSON.parse(await fs.readFile(changedSessionPath, "utf8"));
  assert.equal(changedSession.email, "next-box@example.com");
  assert.ok(changedSession.cookies.length);
  assert.equal((await fs.stat(changedSessionPath)).mode & 0o777, 0o600);
  assert.doesNotMatch(emailChange.output, /local-test-password|JBSWY3DPEHPK3PXP/);
  const manualChange = await runNode([
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--email", "switch-password@example.com", "--change-email",
    "--email-change-result", emailChangeResultPath,
    "--chatgpt-base", baseUrl, "--auth-base", baseUrl, "--verbose",
  ], {
    CHATGPT_LOGIN_PASSWORD: "local-test-password",
    CHATGPT_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
    CHATGPT_NEW_EMAIL: "manual-box@example.com",
    CHATGPT_NEW_MAIL_API_URL: "",
    CHATGPT_NEW_MAIL_REQUEST_BODY: "",
  }, [
    { pattern: /state=waiting New email OTP .*: /, value: "915733" },
    { pattern: /state=rejected New email OTP .*: /, value: "048219" },
  ]);
  assert.equal(manualChange.code, 0, processFailure(manualChange));
  assert.match(manualChange.output, /\[email-change-changed\]/);
  assert.doesNotMatch(manualChange.output, /waiting-otp|915733|048219/);
  const manualState = await fetch(`${baseUrl}/__test/state`).then((response) => response.json());
  assertPasswordSwitch(manualState);
  assert.equal(manualState.emailChangeBeginCount, 1);
  assert.equal(manualState.emailChangeVerifyCount, 2);
  assert.equal(manualState.mailCodeReads, 0);
  assert.equal(manualState.oauthTokenRequests, tokenRequestsBeforeChange);
  const manualResult = JSON.parse(await fs.readFile(emailChangeResultPath, "utf8"));
  assert.equal(manualResult.new_email, "manual-box@example.com");
  assert.equal(manualResult.manual_otp, true);
  assert.deepEqual(Object.keys(manualResult), ["version", "old_email", "new_email", "manual_otp", "changed_at"]);
  console.log("PASS: manual OTP stays on the original change-email session and never polls a mailbox");
  console.log("password/email OTP + 2FA workspace smoke tests passed");
} catch (error) {
  error.message = `${error.message}\nMock server output:\n${serverLogs}`;
  throw error;
} finally {
  if (isRunning(mockServer)) mockServer.kill("SIGKILL");
  await Promise.race([serverExit, delay(2_000)]);
  await fs.rm(tempRoot, { recursive: true, force: true });
}

async function runNode(args, extraEnv, inputSteps = []) {
  const child = spawn(process.execPath, args, {
    cwd: projectRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      TOSUB2_TEST_SENTINEL_TOKEN: "mock-password-verify-challenge",
      TOSUB2_TEST_SENTINEL_SO_TOKEN: "mock-so-token",
      CHATGPT_LOGIN_PASSWORD: "",
      CHATGPT_TOTP_SECRET: "",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  let stepIndex = 0;
  let interactionTail = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout = `${stdout}${chunk}`.slice(-40_000);
    interactionTail = `${interactionTail}${chunk}`.slice(-4_000);
    const step = inputSteps[stepIndex];
    if (step?.pattern.test(interactionTail)) {
      child.stdin.write(`${step.value}\n`);
      stepIndex += 1;
      interactionTail = "";
    }
  });
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-40_000); });
  if (inputSteps.length === 0) child.stdin.end();
  const result = await Promise.race([
    new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code: code ?? 1, signal }));
    }),
    delay(20_000).then(() => null),
  ]);
  if (!result) {
    child.kill("SIGKILL");
    throw new Error("password + 2FA protocol test timed out");
  }
  return { ...result, output: `${stdout}\n${stderr}` };
}

function assertPasswordSwitch(state) {
  assert.equal(state.signinConnection, "");
  assert.equal(state.signinScreenHint, "login_or_signup");
  assert.equal(state.passwordPageVisits, 1);
  assert.equal(state.passwordVerifyCount, 1);
  assert.equal(state.emailOtpValidationCount, 0);
  assert.equal(state.emailOtpResendCount, 0);
  assert.equal(state.authorizeContinueCount, 0);
  assert.equal(state.mfaVerificationCount, 1);
}

async function waitForServer() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (mockServer.exitCode !== null) throw new Error(`mock server exited with code ${mockServer.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/`);
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error(`mock server did not start at ${baseUrl}`);
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function processFailure(result) {
  return `password + 2FA login failed with code ${result.code} and signal ${result.signal || "none"}:\n${result.output}`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRunning(processHandle) {
  return processHandle.exitCode === null && processHandle.signalCode === null;
}
