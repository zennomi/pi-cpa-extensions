/**
 * Read-only access to CLIProxyAPI OAuth token accounts (Codex, Antigravity) for extensions that call
 * upstream APIs directly. Accounts come from the remote Management API when the resolved CPA connection
 * is a non-loopback proxy with a scoped management key, otherwise from the local auth directory.
 * Tokens are never refreshed or written back: CLIProxyAPI owns rotation.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { cpaAuthDir, normalizeBaseUrl, resolveCpaConnection } from "./config.ts";
import {
  CpaHttpError,
  authFileDownloadPath,
  downloadAuthFile,
  listAuthFiles,
  managementUrl,
  type CpaFetch,
} from "./management.ts";
import { expandHome, isRecord, nonEmptyString } from "./util.ts";

export type CliProxyAccountType = "codex" | "antigravity";

export type CliProxyAccountSource = "local" | "remote";

export interface CliProxyAccount {
  type: CliProxyAccountType;
  source: CliProxyAccountSource;
  label: string;
  /** Local file path, or the remote download URL (an identifier only; never read or written). */
  filePath: string;
  fileName: string;
  expiresAt?: number;
  accessToken: string;
  accountId?: string;
  projectId?: string;
  endpoint?: string;
  webSearchModels?: string[];
}

export interface CliProxyRemoteConfig {
  baseUrl: string;
  managementKey: string;
}

export type CliProxyFetch = CpaFetch;

export interface CliProxyAuthOptions {
  dir?: string | null;
  env?: NodeJS.ProcessEnv;
  now?: number;
  /** Remote CLIProxyAPI management config; `null` disables remote, `undefined` uses the shared resolver. */
  remote?: CliProxyRemoteConfig | null;
  fetchImpl?: CliProxyFetch;
  signal?: AbortSignal;
}

const EXPIRY_MARGIN_MS = 60_000;
const REMOTE_CACHE_TTL_MS = 5 * 60_000;
const REMOTE_TIMEOUT_MS = 15_000;

function resolveDir(options: CliProxyAuthOptions = {}): string | undefined {
  if ("dir" in options && options.dir !== undefined) {
    if (options.dir === null) return undefined;
    const trimmed = options.dir.trim();
    return trimmed ? resolve(expandHome(trimmed)) : undefined;
  }
  return cpaAuthDir(options.env);
}

function expiryOf(doc: Record<string, unknown>): number | undefined {
  if (!nonEmptyString(doc.expired)) return undefined;
  const parsed = Date.parse(doc.expired);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isExpiredAt(expiresAt: number | undefined, now: number): boolean {
  return expiresAt !== undefined && expiresAt <= now + EXPIRY_MARGIN_MS;
}

function parseAccountDocument(
  raw: string,
  type: CliProxyAccountType,
  filename: string,
  filePath: string,
  now: number,
  source: CliProxyAccountSource = "local",
): CliProxyAccount | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed)) return undefined;
  if (parsed.type !== type) return undefined;
  if (parsed.disabled === true) return undefined;
  if (!nonEmptyString(parsed.access_token)) return undefined;
  const expiresAt = expiryOf(parsed);
  if (isExpiredAt(expiresAt, now)) return undefined;

  const label = nonEmptyString(parsed.email) ? parsed.email.trim() : filename;
  const base = { type, source, label, filePath, fileName: filename, ...(expiresAt !== undefined ? { expiresAt } : {}) };

  if (type === "codex") {
    if (!nonEmptyString(parsed.account_id)) return undefined;
    return {
      ...base,
      accessToken: parsed.access_token.trim(),
      accountId: parsed.account_id.trim(),
    };
  }

  if (!nonEmptyString(parsed.project_id)) return undefined;

  const account: CliProxyAccount = {
    ...base,
    accessToken: parsed.access_token.trim(),
    projectId: parsed.project_id.trim(),
  };

  if (isRecord(parsed.antigravity_capability_hints)) {
    const hints = parsed.antigravity_capability_hints;
    if (nonEmptyString(hints.endpoint)) {
      account.endpoint = hints.endpoint.trim();
    }
    if (Array.isArray(hints.web_search_model_ids)) {
      const models = hints.web_search_model_ids
        .filter(nonEmptyString)
        .map((model) => model.trim());
      if (models.length > 0) account.webSearchModels = models;
    }
  }

  return account;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortJsonFilenames(entries: string[]): string[] {
  return entries
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .sort(compareCodeUnits);
}

function normalizeRemoteConfig(remote: CliProxyRemoteConfig): CliProxyRemoteConfig {
  const baseUrl = normalizeBaseUrl(remote.baseUrl);
  if (!baseUrl) throw new Error("CLIProxyAPI base URL must be an absolute http(s) URL");
  return { baseUrl, managementKey: remote.managementKey.trim() };
}

/**
 * Remote config from the shared CPA resolver: only a non-loopback proxy with a management key scoped
 * to it is remote. Loopback proxies share this machine's auth directory, which is read directly.
 */
export function cliProxyRemoteConfig(env: NodeJS.ProcessEnv = process.env): CliProxyRemoteConfig | undefined {
  const connection = resolveCpaConnection(env);
  return !connection.loopback && connection.managementKey
    ? { baseUrl: connection.baseUrl, managementKey: connection.managementKey }
    : undefined;
}

/** Whether account loading uses a remote CLIProxyAPI instead of the local directory. */
export function isCliProxyRemoteConfigured(options: Pick<CliProxyAuthOptions, "remote" | "env"> = {}): boolean {
  if (options.remote !== undefined) return options.remote !== null;
  return cliProxyRemoteConfig(options.env ?? process.env) !== undefined;
}

function resolveRemote(options: CliProxyAuthOptions): CliProxyRemoteConfig | undefined {
  if (options.remote !== undefined) return options.remote === null ? undefined : normalizeRemoteConfig(options.remote);
  return cliProxyRemoteConfig(options.env ?? process.env);
}

interface RemoteCacheEntry {
  fetchedAt: number;
  accounts: CliProxyAccount[];
}

const remoteCache = new Map<string, RemoteCacheEntry>();

function remoteCacheKey(remote: CliProxyRemoteConfig, type: CliProxyAccountType): string {
  const keyHash = createHash("sha256").update(remote.managementKey).digest("hex");
  return `${remote.baseUrl}\u0000${keyHash}\u0000${type}`;
}

/** Drops all cached remote accounts. */
export function clearRemoteCliProxyCache(): void {
  remoteCache.clear();
}

function failureReason(error: unknown): string {
  if (error instanceof CpaHttpError) return `HTTP ${error.status}`;
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "timeout";
    const cause = (error as { cause?: unknown }).cause;
    if (isRecord(cause) && nonEmptyString(cause.code)) return cause.code;
    if (cause instanceof Error && cause.message) return cause.message;
    return error.message || error.name;
  }
  return String(error);
}

/** Runs a management call, rewording failures without ever including the management key. */
async function management<T>(call: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`CLIProxyAPI management request failed (${failureReason(error)})`);
  }
}

async function fetchRemoteAccounts(
  remote: CliProxyRemoteConfig,
  type: CliProxyAccountType,
  fetchImpl: CliProxyFetch | undefined,
  signal: AbortSignal | undefined,
  now: number,
): Promise<CliProxyAccount[]> {
  const { baseUrl, managementKey } = remote;
  const request = { fetchImpl, signal, timeoutMs: REMOTE_TIMEOUT_MS };
  const files = await management(() => listAuthFiles(baseUrl, managementKey, request), signal);

  const names = files
    .filter((entry) => (entry.type ?? entry.provider) === type)
    .filter((entry) => entry.disabled !== true && entry.unavailable !== true)
    .map((entry) => entry.name)
    .filter(nonEmptyString)
    .map((name) => name.trim());
  const sortedNames = [...new Set(names)].sort(compareCodeUnits);

  const downloads = await Promise.allSettled(sortedNames.map(async (name) => {
    const raw = await downloadAuthFile(baseUrl, managementKey, name, request);
    return parseAccountDocument(raw, type, name, managementUrl(baseUrl, authFileDownloadPath(name)), now, "remote");
  }));
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");

  const accounts: CliProxyAccount[] = [];
  for (const download of downloads) {
    if (download.status === "fulfilled" && download.value) accounts.push(download.value);
  }
  return accounts;
}

/** Loads accounts from a remote CLIProxyAPI Management API, cached in memory for 5 minutes. */
async function loadRemoteCliProxyAccounts(
  type: CliProxyAccountType,
  remote: CliProxyRemoteConfig,
  options: Pick<CliProxyAuthOptions, "fetchImpl" | "signal" | "now"> = {},
): Promise<CliProxyAccount[]> {
  const now = options.now ?? Date.now();
  const key = remoteCacheKey(remote, type);
  const cached = remoteCache.get(key);
  if (cached && now - cached.fetchedAt < REMOTE_CACHE_TTL_MS) {
    return cached.accounts.filter((account) => !isExpiredAt(account.expiresAt, now));
  }

  const accounts = await fetchRemoteAccounts(remote, type, options.fetchImpl, options.signal, now);
  remoteCache.set(key, { fetchedAt: now, accounts });
  return [...accounts];
}

/**
 * Re-downloads remote accounts after an upstream 401 and returns the same account if its token changed.
 * Returns undefined when the account is local, gone, unchanged, or the reload fails.
 */
export async function reloadRemoteCliProxyAccount(
  account: CliProxyAccount,
  options: CliProxyAuthOptions = {},
): Promise<CliProxyAccount | undefined> {
  if (account.source !== "remote") return undefined;
  let remote: CliProxyRemoteConfig | undefined;
  try {
    remote = resolveRemote(options);
  } catch {
    return undefined;
  }
  if (!remote) return undefined;
  remoteCache.delete(remoteCacheKey(remote, account.type));
  try {
    const accounts = await loadRemoteCliProxyAccounts(account.type, remote, options);
    const fresh = accounts.find((candidate) => candidate.fileName === account.fileName);
    return fresh && fresh.accessToken !== account.accessToken ? fresh : undefined;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return undefined;
  }
}

/**
 * Loads active accounts of `type`. A remote CLIProxyAPI (non-loopback base URL with a scoped management
 * key) replaces the local directory; remote failures throw.
 */
export async function loadCliProxyAccounts(
  type: CliProxyAccountType,
  options: CliProxyAuthOptions = {},
): Promise<CliProxyAccount[]> {
  const remote = resolveRemote(options);
  if (remote) return loadRemoteCliProxyAccounts(type, remote, options);

  const dir = resolveDir(options);
  if (!dir) return [];

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }

  const now = options.now ?? Date.now();
  const accounts: CliProxyAccount[] = [];
  for (const filename of sortJsonFilenames(entries)) {
    const filePath = join(dir, filename);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      continue;
    }
    const account = parseAccountDocument(raw, type, filename, filePath, now);
    if (account) accounts.push(account);
  }
  return accounts;
}

/** Synchronous local-directory check only; remote CLIProxyAPI accounts are not considered. */
export function hasActiveCliProxyAccount(
  type: CliProxyAccountType,
  options: CliProxyAuthOptions = {},
): boolean {
  const dir = resolveDir(options);
  if (!dir) return false;

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }

  const now = options.now ?? Date.now();
  for (const filename of sortJsonFilenames(entries)) {
    const filePath = join(dir, filename);
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    if (parseAccountDocument(raw, type, filename, filePath, now)) {
      return true;
    }
  }
  return false;
}
