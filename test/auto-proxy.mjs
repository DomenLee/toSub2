import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  build711ProxyUrl,
  createAutoProxyStore,
  DEFAULT_711_PORT,
  DEFAULT_711_REGION,
  fallback711Region,
  normalize711BaseUsername,
  parse711ProxyString,
} from "../src/auto-proxy.mjs";
import { proxySupportsSessionRotation, rotateProxySession } from "../src/tls-transport.mjs";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-auto-proxy-"));
try {
  // 1. Base username stripping & 711Proxy string parsing
  assert.equal(
    normalize711BaseUsername("demoUser-region-US-st-California-city-LosAngeles-session-12345678-sessTime-30"),
    "demoUser",
  );

  const parsedColon = parse711ProxyString("as.711proxy.com:20000:myuser-session-11112222:p@ss:word");
  assert.deepEqual(parsedColon, {
    protocol: "http",
    host: "as.711proxy.com",
    port: 20000,
    username: "myuser",
    password: "p@ss:word",
    region: DEFAULT_711_REGION,
  });

  const parsedUrl = parse711ProxyString("socks5h://sub1-region-GB-session-87654321:secret99@global.711proxy.com:10000");
  assert.deepEqual(parsedUrl, {
    protocol: "socks5h",
    host: "global.711proxy.com",
    port: 10000,
    username: "sub1",
    password: "secret99",
    region: "GB",
  });

  // 2. URL building with default JP and session rotation
  const jpUrl = build711ProxyUrl({
    protocol: "http",
    host: "as.711proxy.com",
    port: DEFAULT_711_PORT,
    username: "subuser",
    password: "pw#1",
    region: "JP",
  }, "12345678");
  assert.equal(jpUrl, "http://subuser-region-JP-session-12345678:pw%231@as.711proxy.com:20000");
  assert.equal(proxySupportsSessionRotation(jpUrl), true);

  const rotated = rotateProxySession(jpUrl);
  assert.notEqual(rotated, jpUrl);
  assert.match(rotated, /^http:\/\/subuser-region-JP-session-\d{8}:pw%231@as\.711proxy\.com:20000\/?$/);

  const globalUrl = build711ProxyUrl({
    protocol: "http",
    host: "global.711proxy.com",
    port: 20000,
    username: "subuser",
    password: "pw1",
    region: "",
  }, "23456789");
  assert.equal(globalUrl, "http://subuser-session-23456789:pw1@global.711proxy.com:20000");
  assert.equal(proxySupportsSessionRotation(globalUrl), true);

  // Existing ZooProxy -sid- format still works
  const zooUrl = "socks5h://user-sid-abc12345:pass@proxy.example.com:1080";
  assert.equal(proxySupportsSessionRotation(zooUrl), true);
  assert.match(rotateProxySession(zooUrl), /^socks5h:\/\/user-sid-[A-Za-z0-9]{8}:pass@proxy\.example\.com:1080$/);

  // 3. Encrypted store lifecycle
  const keyFile = path.join(tmpDir, "credential-key");
  const filePath = path.join(tmpDir, "auto-proxy.enc");
  await fs.writeFile(keyFile, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });

  const store = createAutoProxyStore({ filePath, keyFile });
  const initial = await store.load();
  assert.equal(initial.enabled, false);
  assert.equal(initial.configured, false);
  assert.equal(initial.region, "JP");
  assert.equal(store.resolveProxyUrl(), null);

  const saved = await store.save({
    host: "as.711proxy.com",
    port: 20000,
    username: "user_jp-region-US-session-00000000",
    password: "super-secret-password",
    region: "JP",
    enabled: true,
  });
  assert.equal(saved.enabled, true);
  assert.equal(saved.configured, true);
  assert.equal(saved.username, "user_jp");
  assert.equal(saved.region, "JP");
  assert.equal(saved.hasPassword, true);
  assert.equal("password" in saved, false);

  const diskContent = await fs.readFile(filePath, "utf8");
  assert.equal(diskContent.includes("super-secret-password"), false);
  assert.equal(diskContent.includes("user_jp"), false);
  const stat = await fs.stat(filePath);
  assert.equal(stat.mode & 0o777, 0o600);

  // Every authorization gets a new random 8-digit session with region-JP
  const seenSessions = new Set();
  for (let i = 0; i < 10; i += 1) {
    const url = store.resolveProxyUrl();
    const match = /^http:\/\/user_jp-region-JP-session-(\d{8}):super-secret-password@as\.711proxy\.com:20000$/.exec(url);
    assert.ok(match, `Unexpected generated URL: ${url}`);
    seenSessions.add(match[1]);
  }
  assert.ok(seenSessions.size >= 8, `Expected random sessions, got ${seenSessions.size}`);

  // Updating region to US works and unsupported region is rejected
  const updatedUs = await store.save({
    host: "global.711proxy.com",
    port: 20000,
    username: "user_jp",
    password: "",
    region: "US",
    enabled: true,
  });
  assert.equal(updatedUs.region, "US");
  assert.match(store.resolveProxyUrl(), /^http:\/\/user_jp-region-US-session-\d{8}:super-secret-password@global\.711proxy\.com:20000$/);

  await assert.rejects(
    () => store.save({
      host: "global.711proxy.com",
      port: 20000,
      username: "user_jp",
      password: "",
      region: "GB",
      enabled: true,
    }),
    /日本（JP）或美国（US）/,
  );

  // Updating without password keeps encrypted password
  const updated = await store.save({
    host: "global.711proxy.com",
    port: 20000,
    username: "user_jp",
    password: "",
    region: "JP",
    enabled: true,
  });
  assert.equal(updated.host, "global.711proxy.com");
  assert.equal(updated.hasPassword, true);
  assert.match(store.resolveProxyUrl(), /^http:\/\/user_jp-region-JP-session-\d{8}:super-secret-password@global\.711proxy\.com:20000$/);

  assert.equal(fallback711Region("JP"), "US");
  assert.equal(fallback711Region("US"), "JP");
  assert.equal(fallback711Region("GB"), null);
  assert.match(store.resolveProxyUrl("US"), /^http:\/\/user_jp-region-US-session-\d{8}:super-secret-password@global\.711proxy\.com:20000$/);

  // Reloading in a fresh store instance restores encrypted config
  const reloadedStore = createAutoProxyStore({ filePath, keyFile });
  const reloadedSummary = await reloadedStore.load();
  assert.equal(reloadedSummary.enabled, true);
  assert.equal(reloadedSummary.host, "global.711proxy.com");
  assert.equal(reloadedSummary.region, "JP");
  assert.match(reloadedStore.resolveProxyUrl(), /^http:\/\/user_jp-region-JP-session-\d{8}:super-secret-password@global\.711proxy\.com:20000$/);

  // Disabling stops auto proxy resolution
  await reloadedStore.save({
    host: "global.711proxy.com",
    port: 20000,
    username: "user_jp",
    region: "JP",
    enabled: false,
  });
  assert.equal(reloadedStore.resolveProxyUrl(), null);

  // Clearing removes encrypted file
  const cleared = await reloadedStore.clear();
  assert.equal(cleared.configured, false);
  assert.equal(cleared.enabled, false);
  await assert.rejects(() => fs.stat(filePath), { code: "ENOENT" });

  console.log("PASS: 711Proxy auto-proxy unit tests");
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}
