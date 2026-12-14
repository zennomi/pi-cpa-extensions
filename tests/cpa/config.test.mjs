// Shared CLIProxyAPI connection resolution (local vs remote proxy). Fully offline.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  agentDir,
  cpaAuthDir,
  cpaEnv,
  DEFAULT_BASE_URL,
  isLoopbackUrl,
  normalizeBaseUrl,
  resolveApiKey,
  resolveBaseUrl,
  resolveCpaApiConnection,
  resolveCpaConnection,
  resolveManagementKey,
} from "../../lib/cpa/config.ts";

const REMOTE = "http://52.0.0.1:8173";
const GUI_KEY = "gui-key-not-a-secret";

// Per-file sandbox (each test file runs in its own process). The GUI config.toml lives under
// os.homedir() on macOS and under XDG_CONFIG_HOME / APPDATA elsewhere; write all three.
const root = mkdtempSync(join(tmpdir(), "pi-cpa-config-"));
process.env.HOME = root;
process.env.USERPROFILE = root;
const baseEnv = {
  PI_AGENT_DIR: join(root, "agent"),
  XDG_CONFIG_HOME: join(root, ".config"),
  APPDATA: join(root, "AppData"),
};
mkdirSync(baseEnv.PI_AGENT_DIR, { recursive: true });
for (const dir of [
  join(homedir(), "Library", "Application Support", "com.cpa.gui"),
  join(baseEnv.XDG_CONFIG_HOME, "com.cpa.gui"),
  join(baseEnv.APPDATA, "com.cpa.gui"),
]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), `management-secret-key = "${GUI_KEY}"\n`);
}
const quotaJson = join(baseEnv.PI_AGENT_DIR, "cliproxyapi-quota.json");
const providerJson = join(baseEnv.PI_AGENT_DIR, "cliproxyapi.json");

/** Fresh env object plus config files for one test; config files are removed afterwards. */
function configure(t, { env = {}, quota, provider } = {}) {
  if (quota) writeFileSync(quotaJson, JSON.stringify(quota));
  if (provider) writeFileSync(providerJson, JSON.stringify(provider));
  t.after(() => {
    rmSync(quotaJson, { force: true });
    rmSync(providerJson, { force: true });
  });
  return { ...baseEnv, ...env };
}

test.after(() => rmSync(root, { recursive: true, force: true }));

test("normalizeBaseUrl accepts origin, API, management page and sub-path forms", () => {
  const cases = {
    "http://52.0.0.1:8173": REMOTE,
    "http://52.0.0.1:8173/": REMOTE,
    "http://52.0.0.1:8173/v1": REMOTE,
    "http://52.0.0.1:8173/v1/": REMOTE,
    "http://52.0.0.1:8173/v1beta": REMOTE,
    "http://52.0.0.1:8173/management.html#/": REMOTE,
    "http://52.0.0.1:8173/management.html#/usage?x=1": REMOTE,
    "http://52.0.0.1:8173/management.html?x=1#/auth": REMOTE,
    "http://52.0.0.1:8173/v0/management": REMOTE,
    "http://52.0.0.1:8173/v0/management/": REMOTE,
    "http://52.0.0.1:8173/v0/management/auth-files": REMOTE,
    " http://52.0.0.1:8173/management.html#/ ": REMOTE,
    "  https://cpa.example.com/?token=abc  ": "https://cpa.example.com",
    "https://example.com/cpa/v1": "https://example.com/cpa",
    "https://example.com/cpa/management.html": "https://example.com/cpa",
    "http://localhost:8317/v1": "http://localhost:8317",
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(normalizeBaseUrl(input), expected, input);
  for (const bad of ["", "   ", "not a url", "ftp://host", "http://user:pass@host:8173", "http://user@host", 42, undefined]) {
    assert.equal(normalizeBaseUrl(bad), undefined, String(bad));
  }
});

test("isLoopbackUrl only matches local hosts", () => {
  for (const url of ["http://localhost:8317", "http://127.0.0.1:8317", "http://127.1.2.3", "http://[::1]:8317"]) {
    assert.ok(isLoopbackUrl(url), url);
  }
  for (const url of [REMOTE, "https://cpa.example.com", "http://127.0.0.1.evil.com", "http://localhost.evil.com", "nonsense"]) {
    assert.ok(!isLoopbackUrl(url), url);
  }
});

test("base URL precedence: env → quota JSON → provider JSON → default", (t) => {
  const env = configure(t);
  assert.equal(resolveBaseUrl(env), DEFAULT_BASE_URL);
  writeFileSync(providerJson, JSON.stringify({ baseUrl: "http://localhost:9999/v1" }));
  assert.equal(resolveBaseUrl(env), "http://localhost:9999");
  writeFileSync(quotaJson, JSON.stringify({ baseUrl: `${REMOTE}/management.html#/` }));
  assert.equal(resolveBaseUrl(env), REMOTE, "quota config wins over provider config");
  assert.equal(resolveBaseUrl({ ...env, CLIPROXYAPI_BASE_URL: "https://env.example.com/v1" }), "https://env.example.com", "env wins");
  assert.equal(resolveBaseUrl({ ...env, CLIPROXYAPI_BASE_URL: "not a url" }), REMOTE, "invalid value falls through");
});

test("canonical CLIPROXYAPI_* env wins over legacy CLI_PROXY_API_* aliases", (t) => {
  const env = configure(t);
  assert.equal(resolveBaseUrl({ ...env, CLI_PROXY_API_URL: "https://legacy.example.com" }), "https://legacy.example.com");
  assert.equal(
    resolveBaseUrl({ ...env, CLIPROXYAPI_BASE_URL: "https://canonical.example.com", CLI_PROXY_API_URL: "https://legacy.example.com" }),
    "https://canonical.example.com",
  );
  assert.equal(
    resolveBaseUrl({ ...env, CLIPROXYAPI_BASE_URL: "garbage", CLI_PROXY_API_URL: "https://legacy.example.com" }),
    "https://legacy.example.com",
    "an invalid canonical value falls through to the alias",
  );
  assert.equal(resolveManagementKey(REMOTE, { ...env, CLI_PROXY_API_MANAGEMENT_KEY: "legacy" }), "legacy");
  assert.equal(
    resolveManagementKey(REMOTE, { ...env, CLIPROXYAPI_MANAGEMENT_KEY: "canonical", CLI_PROXY_API_MANAGEMENT_KEY: "legacy" }),
    "canonical",
  );
  assert.equal(cpaEnv("CLIPROXYAPI_AUTH_DIR", { CLIPROXYAPI_AUTH_DIR: "", CLI_PROXY_API_AUTH_DIR: "/legacy" }), "");
});

test("equivalent URL forms resolve to the same base (one cache scope)", (t) => {
  const env = configure(t);
  const forms = [REMOTE, `${REMOTE}/`, `${REMOTE}/v1`, `${REMOTE}/management.html#/`, `${REMOTE}/v0/management`];
  const resolved = new Set(forms.map((form) => resolveBaseUrl({ ...env, CLIPROXYAPI_BASE_URL: form })));
  assert.deepEqual([...resolved], [REMOTE]);
});

test("GUI config.toml key is used for loopback proxies only", (t) => {
  const env = configure(t);
  assert.equal(resolveManagementKey(undefined, env), GUI_KEY, "default localhost base uses GUI key");
  assert.equal(resolveManagementKey("http://localhost:8317", env), GUI_KEY);
  assert.equal(resolveManagementKey("http://[::1]:8317", env), GUI_KEY);
  assert.equal(resolveManagementKey(REMOTE, env), undefined, "remote never receives the local GUI key");
  assert.equal(resolveManagementKey(undefined, { ...env, CLIPROXYAPI_BASE_URL: REMOTE }), undefined, "default follows the resolved base");
});

test("management key precedence: env → quota JSON (remote allowed) → GUI", (t) => {
  const env = configure(t, { quota: { baseUrl: REMOTE, managementKey: "json-key" } });
  assert.equal(resolveManagementKey(undefined, env), "json-key");
  assert.equal(resolveManagementKey("http://127.0.0.1:8317", env), "json-key", "JSON overrides GUI on loopback too");
  assert.equal(resolveManagementKey(undefined, { ...env, CLIPROXYAPI_MANAGEMENT_KEY: "env-key" }), "env-key");
});

test("a JSON key reaches a remote host only when the JSON declares that host", (t) => {
  const env = configure(t, { quota: { managementKey: "local-json-key" }, provider: { baseUrl: `${REMOTE}/v1` } });
  assert.equal(resolveBaseUrl(env), REMOTE);
  assert.equal(resolveManagementKey(undefined, env), undefined, "bare JSON key is a local override, not sent to the provider's remote");
  assert.equal(resolveManagementKey("http://127.0.0.1:8317", env), "local-json-key");
  writeFileSync(quotaJson, JSON.stringify({ baseUrl: "https://other.example.com", managementKey: "other-key" }));
  assert.equal(resolveManagementKey(REMOTE, env), undefined, "key bound to another host is not sent here");
  writeFileSync(quotaJson, JSON.stringify({ baseUrl: `${REMOTE}/management.html#/`, managementKey: "remote-key" }));
  assert.equal(resolveManagementKey(undefined, env), "remote-key", "equivalent URL forms match");
});

test("resolveCpaConnection pairs the base with the key scoped to it", (t) => {
  const env = configure(t, { quota: { managementKey: "local-json-key" }, provider: { baseUrl: `${REMOTE}/v1` } });
  assert.deepEqual(resolveCpaConnection(env), { baseUrl: REMOTE, loopback: false });
  assert.deepEqual(resolveCpaConnection({ ...env, CLIPROXYAPI_BASE_URL: "http://localhost:8317/v1" }), {
    baseUrl: "http://localhost:8317",
    loopback: true,
    managementKey: "local-json-key",
  });
});

test("client API key: env wins, cliproxyapi.json key is scoped to loopback or its own baseUrl", (t) => {
  const env = configure(t, { provider: { baseUrl: "http://127.0.0.1:8317", apiKey: "json-api-key" } });
  assert.equal(resolveApiKey(undefined, env), "json-api-key");
  assert.equal(resolveApiKey("http://localhost:9000", env), "json-api-key", "any loopback proxy may receive it");
  assert.equal(resolveApiKey(REMOTE, env), undefined, "a remote host the JSON does not declare never receives it");
  assert.equal(resolveApiKey(REMOTE, { ...env, CLIPROXYAPI_API_KEY: "env-api-key" }), "env-api-key", "env key is explicit");
  assert.equal(resolveApiKey(undefined, { ...env, CLIPROXYAPI_API_KEY: "env-api-key" }), "env-api-key", "env wins");
  assert.equal(resolveApiKey(undefined, { ...env, CLIPROXYAPI_API_KEY: "  " }), "json-api-key", "blank env falls through");

  writeFileSync(providerJson, JSON.stringify({ baseUrl: `${REMOTE}/v1`, apiKey: "remote-api-key" }));
  assert.equal(resolveApiKey(undefined, env), "remote-api-key", "the JSON's own remote base receives its key");
  assert.equal(resolveApiKey("https://other.example.com", env), undefined);

  writeFileSync(quotaJson, JSON.stringify({ baseUrl: "https://other.example.com" }));
  assert.equal(resolveApiKey(undefined, env), undefined, "the key follows the resolved base, not the provider JSON");
  assert.deepEqual(resolveCpaApiConnection(env), { baseUrl: "https://other.example.com", loopback: false });
});

test("resolveCpaApiConnection pairs the base with the client key scoped to it", (t) => {
  const env = configure(t, { provider: { apiKey: "local-api-key" } });
  assert.deepEqual(resolveCpaApiConnection(env), { baseUrl: DEFAULT_BASE_URL, loopback: true, apiKey: "local-api-key" });
  assert.deepEqual(resolveCpaApiConnection({ ...env, CLIPROXYAPI_BASE_URL: REMOTE }), { baseUrl: REMOTE, loopback: false });
});

test("agentDir and cpaAuthDir honor env overrides", () => {
  assert.equal(agentDir({ PI_AGENT_DIR: "/tmp/agent" }), "/tmp/agent");
  assert.equal(agentDir({}), join(homedir(), ".pi", "agent"));
  assert.equal(cpaAuthDir({}), resolve(join(homedir(), ".cli-proxy-api")));
  assert.equal(cpaAuthDir({ CLIPROXYAPI_AUTH_DIR: "~/cpa-auth" }), resolve(join(homedir(), "cpa-auth")));
  assert.equal(cpaAuthDir({ CLI_PROXY_API_AUTH_DIR: "/legacy" }), resolve("/legacy"));
  assert.equal(cpaAuthDir({ CLIPROXYAPI_AUTH_DIR: "/canonical", CLI_PROXY_API_AUTH_DIR: "/legacy" }), resolve("/canonical"));
});
