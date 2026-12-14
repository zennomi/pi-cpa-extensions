// Preloaded by `npm test` (`node --test --import`): isolates every test process from the developer's
// CLIProxyAPI setup (env vars, ~/.pi/agent configs, EasyCLIProxyAPI GUI key, ~/.cli-proxy-api, quota cache).
// Child processes inherit the same temporary home through PI_CPA_TEST_HOME; the creator removes it on exit.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CPA_ENV = [
  "CLIPROXYAPI_BASE_URL",
  "CLIPROXYAPI_MANAGEMENT_KEY",
  "CLIPROXYAPI_AUTH_DIR",
  "CLIPROXYAPI_API_KEY",
  "CLI_PROXY_API_URL",
  "CLI_PROXY_API_MANAGEMENT_KEY",
  "CLI_PROXY_API_AUTH_DIR",
  "CODEX_HOME",
];
const CPA_ENV_PREFIXES = ["CODEX_WEB_", "AGY_WEB_", "CLIPROXYAPI_IMAGE_"];

let root = process.env.PI_CPA_TEST_HOME;
if (!root) {
  root = mkdtempSync(join(tmpdir(), "pi-cpa-test-home-"));
  process.env.PI_CPA_TEST_HOME = root;
  const owned = root;
  process.on("exit", () => rmSync(owned, { recursive: true, force: true }));
}

process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.PI_AGENT_DIR = join(root, ".pi", "agent");
process.env.XDG_CONFIG_HOME = join(root, ".config");
process.env.APPDATA = join(root, "AppData", "Roaming");
mkdirSync(process.env.PI_AGENT_DIR, { recursive: true });
for (const name of Object.keys(process.env)) {
  if (CPA_ENV.includes(name) || CPA_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) delete process.env[name];
}
