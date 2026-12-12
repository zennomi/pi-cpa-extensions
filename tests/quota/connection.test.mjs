// Offline quota-extension tests for local vs remote proxies (key scoping, error hints).
// Pure resolver precedence lives in tests/cpa/config.test.mjs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// GUI config.toml is located via HOME / XDG / APPDATA; isolate everything before loading the extension.
const root = mkdtempSync(join(tmpdir(), "cpa-quota-config-"));
const agentDir = join(root, "agent");
mkdirSync(agentDir, { recursive: true });
process.env.PI_AGENT_DIR = agentDir;
process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.XDG_CONFIG_HOME = join(root, ".config");
process.env.APPDATA = join(root, "AppData");
delete process.env.CLIPROXYAPI_BASE_URL;
delete process.env.CLIPROXYAPI_MANAGEMENT_KEY;

const GUI_KEY = "gui-key-not-a-secret";
for (const dir of [
  join(root, "Library", "Application Support", "com.cpa.gui"),
  join(root, ".config", "com.cpa.gui"),
  join(root, "AppData", "com.cpa.gui"),
]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), `management-secret-key = "${GUI_KEY}"\n`);
}

const { default: quotaExtension } = await import("../../extensions/quota/index.ts");
const { createQuotaClient } = await import("../../lib/quota/client.ts");
const { isProxyModel } = await import("../../lib/quota/routing.ts");
const { normalizeBaseUrl } = await import("../../lib/cpa/config.ts");

const quotaJson = join(agentDir, "cliproxyapi-quota.json");
const providerJson = join(agentDir, "cliproxyapi.json");
const REMOTE = "http://52.0.0.1:8173";

function configure(t, { env = {}, quota, provider } = {}) {
  for (const [name, value] of Object.entries(env)) process.env[name] = value;
  if (quota) writeFileSync(quotaJson, JSON.stringify(quota));
  if (provider) writeFileSync(providerJson, JSON.stringify(provider));
  t.after(() => {
    for (const name of ["CLIPROXYAPI_BASE_URL", "CLIPROXYAPI_MANAGEMENT_KEY", "CLI_PROXY_API_URL", "CLI_PROXY_API_MANAGEMENT_KEY"]) {
      delete process.env[name];
    }
    rmSync(quotaJson, { force: true });
    rmSync(providerJson, { force: true });
  });
}

test.after(() => rmSync(root, { recursive: true, force: true }));

test("isProxyModel matches a remote proxy by host+port, regardless of pasted URL form", () => {
  const base = normalizeBaseUrl(`${REMOTE}/management.html#/`);
  assert.ok(isProxyModel({ provider: "x", id: "m", baseUrl: `${REMOTE}/v1` }, base));
  assert.ok(!isProxyModel({ provider: "x", id: "m", baseUrl: "http://127.0.0.1:8173/v1" }, base));
  assert.ok(isProxyModel({ provider: "x", id: "m", baseUrl: "http://localhost:8317/v1" }, "http://127.0.0.1:8317"));
});

function harness(t) {
  const handlers = new Map();
  const commands = new Map();
  const notifications = [];
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return Response.json({ error: "unauthorized" }, { status: 401 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  quotaExtension({
    on: (name, handler) => handlers.set(name, handler),
    registerCommand: (name, command) => commands.set(name, command),
    registerShortcut() {},
  }, createQuotaClient({ cacheDir: false }));
  const ctx = { hasUI: false, mode: "print", model: undefined, ui: { notify: (...args) => notifications.push(args), setStatus() {} } };
  return {
    notifications, requests,
    async run() {
      await handlers.get("session_start")({}, ctx);
      await commands.get("quota").handler("", ctx);
      await handlers.get("session_shutdown")({}, ctx);
    },
  };
}

test("remote proxy without a key reports a clear error and sends nothing", async (t) => {
  configure(t, { env: { CLIPROXYAPI_BASE_URL: `${REMOTE}/management.html#/` } });
  const h = harness(t);
  await h.run();
  assert.deepEqual(h.requests, [], "local GUI key never leaves the machine");
  const [message, level] = h.notifications.at(-1);
  assert.equal(level, "error");
  assert.match(message, /Management key not found for remote proxy http:\/\/52\.0\.0\.1:8173\b/);
  assert.match(message, /never sent to remote hosts/);
});

test("bare local JSON key is not sent to a remote env base URL", async (t) => {
  configure(t, { env: { CLIPROXYAPI_BASE_URL: REMOTE }, quota: { managementKey: "local-json-key" } });
  const h = harness(t);
  await h.run();
  assert.deepEqual(h.requests, []);
  assert.match(h.notifications.at(-1)[0], /Management key not found for remote proxy/);
});

test("management 401 on a remote proxy hints at the key / allow-remote", async (t) => {
  configure(t, { quota: { baseUrl: REMOTE, managementKey: "wrong-key" } });
  const h = harness(t);
  await h.run();
  assert.ok(h.requests.length > 0 && h.requests.every((url) => url.startsWith(`${REMOTE}/v0/management/`)), h.requests.join(", "));
  const [message, level] = h.notifications.at(-1);
  assert.equal(level, "error");
  assert.match(message, /management HTTP 401 — check the management key/);
  assert.match(message, /remote-management\.allow-remote/);
});

test("legacy CLI_PROXY_API_* aliases select the same remote proxy and key", async (t) => {
  configure(t, { env: { CLI_PROXY_API_URL: `${REMOTE}/management.html#/` } });
  const h = harness(t);
  await h.run();
  assert.deepEqual(h.requests, [], "local GUI key never leaves the machine");
  assert.match(h.notifications.at(-1)[0], /Management key not found for remote proxy http:\/\/52\.0\.0\.1:8173\b/);

  process.env.CLI_PROXY_API_MANAGEMENT_KEY = "legacy-remote-key";
  const keyed = harness(t);
  await keyed.run();
  assert.ok(keyed.requests.length > 0 && keyed.requests.every((url) => url.startsWith(`${REMOTE}/v0/management/`)), keyed.requests.join(", "));
  assert.match(keyed.notifications.at(-1)[0], /management HTTP 401/);
});
