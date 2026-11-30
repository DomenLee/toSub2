import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import vm from "node:vm";

const source = await fs.readFile(new URL("../src/console-server.mjs", import.meta.url), "utf8");
const deletion = source.slice(source.indexOf("async function deleteJobsByEmail("), source.indexOf("function downloadTimestamp("));
const restoration = source.slice(source.indexOf("async function syncCompletedOutputs("), source.indexOf("async function recoverActivatedTotpCredential("));
for (const mode of ["output", "checkpoint", "metadata"]) {
  const jobs = new Map();
  const deletedJobIds = new Set();
  const metadata = { email: "deleted@example.invalid", status: "failed" };
  let entered;
  let resume;
  let directoryRemoved = false;
  const paused = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const missing = () => { throw Object.assign(new Error("not found"), { code: "ENOENT" }); };
  const context = {
    jobs, deletedJobIds, path, crypto, OUTPUT_ROOT: "/fixture", outputSyncPromise: null, lastOutputSyncAt: 0,
    JOB_META_FILENAME: "job-meta.json", LOGIN_CHECKPOINT_FILENAME: "checkpoint.json",
    TOTP_SETUP_RESULT_FILENAME: "totp.json", PASSWORD_ADD_RESULT_FILENAME: "password.json", EMAIL_CHANGE_RESULT_FILENAME: "email.json",
    fs: {
      readdir: async () => [{ name: "job-1", isDirectory: () => true }],
      readFile: async name => {
        if (name.endsWith("job-meta.json")) return JSON.stringify(metadata);
        if (mode === "output" && name.endsWith("sub2api-import-oauth.json")) return JSON.stringify({ type: "sub2api-data", accounts: [{ credentials: { email: metadata.email } }] });
        if (mode === "checkpoint" && name.endsWith("checkpoint.json")) return JSON.stringify({ version: 1, email: metadata.email });
        return missing();
      },
      stat: async () => ({ mtime: new Date() }),
      rm: async () => { directoryRemoved = true; },
    },
    loadStoredLoginCredentials: async () => { entered(); await gate; return {}; },
    recoverAddedPasswordCredential: async ({ credentials }) => ({ credentials }),
    recoverActivatedTotpCredential: async ({ credentials }) => ({ credentials }),
    recoverCompletedEmailChange: async () => {}, emailPool: { releaseUnheld: async () => {} },
    validateMailApiUrl: () => false, isEmail: () => true, isTerminalStatus: status => status === "failed",
    restoredOutputOperationState: () => ({ status: "completed" }), restoredMissingCredentials: () => [],
    stopMailPolling: () => {}, releaseSmsNumber: () => {}, deleteStoredLoginCredentials: async () => {}, scheduleQueuedJobs: () => {},
  };
  for (const name of ["restoredCredentialFlags", "restoredTotpSetupState", "restoredProxyRiskState", "restoredAutoRepairState", "restoredEmailChangeState", "restoredSmsState", "newSmsState"]) context[name] = () => ({});
  vm.createContext(context);
  vm.runInContext(deletion + restoration, context);
  const scanning = context.syncCompletedOutputs(true);
  await paused;
  // A concurrent request deletes a known job while a prior disk scan is suspended.
  jobs.set("job-1", { id: "job-1", email: metadata.email, outputPath: "/fixture/job-1/sub2api-import-oauth.json" });
  await context.deleteJobsByEmail(metadata.email);
  assert.equal(directoryRemoved, true);
  assert.equal(jobs.size, 0);
  resume();
  await scanning;
  assert.equal(jobs.size, 0, `${mode}: an in-flight disk scan must not restore a deleted job`);
  await context.syncCompletedOutputs(true);
  assert.equal(jobs.size, 0, `${mode}: later scans must ignore the deleted id`);
}
console.log("PASS: deleted output/checkpoint/metadata jobs stay deleted during and after concurrent restoration");
