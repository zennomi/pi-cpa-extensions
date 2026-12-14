/**
 * Shared CLIProxyAPI (CPA) connection resolution for every extension in this package.
 *
 * Credential discipline: the management key is never written anywhere. Local keys never leave the
 * machine: the EasyCLIProxyAPI GUI key is loopback-only, and a `cliproxyapi-quota.json` key reaches a
 * remote host only when the same JSON declares that host as its `baseUrl`.
 *
 * Everything is evaluated per call (no import-time snapshots), so env/config edits apply on the next use.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandHome, firstString, readJson } from "./util.ts";

export type CpaEnv = NodeJS.ProcessEnv;

export const DEFAULT_BASE_URL = "http://127.0.0.1:8317";
/** Shared config for the CPA extensions (`baseUrl`, `managementKey`). Name kept from pi-cliproxyapi-quota. */
export const CPA_CONFIG_FILE = "cliproxyapi-quota.json";
/** Config of the official `@router-for-me/pi-cliproxyapi-provider`; only its `baseUrl` and `apiKey` are read. */
export const PROVIDER_CONFIG_FILE = "cliproxyapi.json";

/** Canonical env names and their legacy aliases (from pi-codex-web). The canonical name wins. */
export const CPA_ENV_ALIASES = {
  CLIPROXYAPI_BASE_URL: ["CLI_PROXY_API_URL"],
  CLIPROXYAPI_MANAGEMENT_KEY: ["CLI_PROXY_API_MANAGEMENT_KEY"],
  CLIPROXYAPI_AUTH_DIR: ["CLI_PROXY_API_AUTH_DIR"],
  /** Client API key for `/v1/*`; same name as `@router-for-me/pi-cliproxyapi-provider` uses. */
  CLIPROXYAPI_API_KEY: [],
} as const;

export type CpaEnvName = keyof typeof CPA_ENV_ALIASES;

/** Every set value for a canonical CPA env var, canonical first, then legacy aliases. */
export function cpaEnvValues(name: CpaEnvName, env: CpaEnv = process.env): string[] {
  const values: string[] = [];
  for (const key of [name, ...CPA_ENV_ALIASES[name]]) {
    const value = env[key];
    if (value !== undefined) values.push(value);
  }
  return values;
}

/** First set value (even if empty) of a canonical CPA env var or its aliases. */
export function cpaEnv(name: CpaEnvName, env: CpaEnv = process.env): string | undefined {
  return cpaEnvValues(name, env)[0];
}

/** Pi agent directory (`PI_AGENT_DIR` or `~/.pi/agent`). */
export function agentDir(env: CpaEnv = process.env): string {
  return env.PI_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

/** The shared `cliproxyapi-quota.json` config object, if present. */
export function cpaConfig(env: CpaEnv = process.env): Record<string, unknown> | undefined {
  return readJson(join(agentDir(env), CPA_CONFIG_FILE));
}

/** True for localhost / 127.0.0.0/8 / ::1 endpoints (the only hosts that may receive local keys). */
export function isLoopbackUrl(value: string | URL): boolean {
  try {
    const host = (value instanceof URL ? value : new URL(value)).hostname.toLowerCase();
    return host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

/**
 * Normalizes a pasted proxy address to the root the management API lives under. Accepts the origin,
 * the API URL (`…/v1`), the management page (`…/management.html#/`) or `…/v0/management`; keeps any
 * other reverse-proxy sub-path. Non-http(s) URLs and URLs with userinfo are rejected (undefined).
 */
export function normalizeBaseUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return undefined;
  const path = url.pathname.replace(/\/+$/, "")
    .replace(/\/management\.html$/i, "")
    .replace(/\/v0\/management(?:\/.*)?$/i, "")
    .replace(/\/v1(?:beta)?$/i, "")
    .replace(/\/+$/, "");
  return url.origin + path;
}

/** env (`CLIPROXYAPI_BASE_URL`, alias `CLI_PROXY_API_URL`) → cliproxyapi-quota.json → cliproxyapi.json → localhost. */
export function resolveBaseUrl(env: CpaEnv = process.env): string {
  const candidates = [
    ...cpaEnvValues("CLIPROXYAPI_BASE_URL", env),
    cpaConfig(env)?.baseUrl,
    readJson(join(agentDir(env), PROVIDER_CONFIG_FILE))?.baseUrl,
  ];
  for (const candidate of candidates) {
    const base = normalizeBaseUrl(candidate);
    if (base) return base;
  }
  return DEFAULT_BASE_URL;
}

/** EasyCLIProxyAPI GUI `config.toml` candidate locations, per platform. */
export function guiConfigCandidates(env: CpaEnv = process.env): string[] {
  const home = homedir();
  if (process.platform === "darwin") {
    return [join(home, "Library", "Application Support", "com.cpa.gui", "config.toml")];
  }
  if (process.platform === "win32") {
    const appData = env.APPDATA || join(home, "AppData", "Roaming");
    return [join(appData, "com.cpa.gui", "config.toml")];
  }
  const xdg = env.XDG_CONFIG_HOME || join(home, ".config");
  return [join(xdg, "com.cpa.gui", "config.toml")];
}

/** Reads `management-secret-key = "..."` from the GUI TOML without a TOML dependency. */
function readManagementKeyFromToml(env: CpaEnv): string | undefined {
  for (const path of guiConfigCandidates(env)) {
    try {
      const text = readFileSync(path, "utf8");
      const match = text.match(/^\s*management-secret-key\s*=\s*"([^"]+)"/m);
      if (match?.[1]) return match[1];
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

/**
 * env (`CLIPROXYAPI_MANAGEMENT_KEY`, alias `CLI_PROXY_API_MANAGEMENT_KEY`) → cliproxyapi-quota.json
 * `managementKey` → EasyCLIProxyAPI GUI config.toml. The GUI key is loopback-only; the JSON key reaches a
 * remote host only when the same JSON declares that host as its `baseUrl` (a bare JSON key is local-only).
 */
export function resolveManagementKey(base?: string, env: CpaEnv = process.env): string | undefined {
  const target = base ?? resolveBaseUrl(env);
  const config = cpaConfig(env);
  const loopback = isLoopbackUrl(target);
  const configBase = normalizeBaseUrl(config?.baseUrl);
  const jsonKeyAllowed = loopback || (configBase !== undefined && configBase === normalizeBaseUrl(target));
  return firstString(
    ...cpaEnvValues("CLIPROXYAPI_MANAGEMENT_KEY", env),
    jsonKeyAllowed ? config?.managementKey : undefined,
    loopback ? readManagementKeyFromToml(env) : undefined,
  );
}

export interface CpaConnection {
  baseUrl: string;
  /** Key scoped to `baseUrl`; undefined when none may be sent there. */
  managementKey?: string;
  loopback: boolean;
}

/** The active proxy and the key scoped to it; the key is always resolved against this same base. */
export function resolveCpaConnection(env: CpaEnv = process.env): CpaConnection {
  const baseUrl = resolveBaseUrl(env);
  const managementKey = resolveManagementKey(baseUrl, env);
  return { baseUrl, loopback: isLoopbackUrl(baseUrl), ...(managementKey ? { managementKey } : {}) };
}

/**
 * CPA client API key (one of the proxy's `api-keys`) for the OpenAI-compatible `/v1/*` endpoints:
 * env `CLIPROXYAPI_API_KEY` → `cliproxyapi.json` `apiKey`. The JSON key is sent only to loopback proxies or
 * to the host that the same JSON declares as its `baseUrl` (the same scoping as the management key).
 */
export function resolveApiKey(base?: string, env: CpaEnv = process.env): string | undefined {
  const target = base ?? resolveBaseUrl(env);
  const provider = readJson(join(agentDir(env), PROVIDER_CONFIG_FILE));
  const providerBase = normalizeBaseUrl(provider?.baseUrl);
  const jsonKeyAllowed = isLoopbackUrl(target) || (providerBase !== undefined && providerBase === normalizeBaseUrl(target));
  return firstString(...cpaEnvValues("CLIPROXYAPI_API_KEY", env), jsonKeyAllowed ? provider?.apiKey : undefined);
}

export interface CpaApiConnection {
  baseUrl: string;
  /** Client API key scoped to `baseUrl`; undefined when none may be sent there. */
  apiKey?: string;
  loopback: boolean;
}

/** The active proxy and the client API key scoped to it (for `/v1/*` requests). */
export function resolveCpaApiConnection(env: CpaEnv = process.env): CpaApiConnection {
  const baseUrl = resolveBaseUrl(env);
  const apiKey = resolveApiKey(baseUrl, env);
  return { baseUrl, loopback: isLoopbackUrl(baseUrl), ...(apiKey ? { apiKey } : {}) };
}

/**
 * Local CLIProxyAPI auth directory: `CLIPROXYAPI_AUTH_DIR` (alias `CLI_PROXY_API_AUTH_DIR`) or
 * `~/.cli-proxy-api`. A set-but-blank value disables local loading (undefined).
 */
export function cpaAuthDir(env: CpaEnv = process.env): string | undefined {
  const configured = cpaEnv("CLIPROXYAPI_AUTH_DIR", env);
  if (configured !== undefined) {
    const trimmed = configured.trim();
    return trimmed ? resolve(expandHome(trimmed)) : undefined;
  }
  return resolve(join(homedir(), ".cli-proxy-api"));
}
