/**
 * Cross-process shared quota state under `<agent dir>/cache/cliproxyapi-quota/<scope hash>/`.
 * Persists only normalized quota/manual resets and allowlisted routing metadata, never secrets.
 * File locks protect short synchronous disk transactions only, never HTTP calls.
 */

import { createHash, randomUUID } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "../cpa/util.ts";
import { LOCK_STALE_MS, QUOTA_TTL_MS } from "./constants.ts";
import type { CredentialModels, ManualResets, Win } from "./types.ts";

export interface Flight<T> { controller: AbortController; promise: Promise<T>; users: number }
export interface AccountCache {
  owner?: string;
  fetchingUntil?: number;
  windows?: Win[];
  manualResets?: ManualResets;
  manualResetsError?: string;
  checkedAt?: number;
  retryAt: number;
  failures: number;
  error?: string;
  rateLimited?: boolean;
  flight?: Flight<void>;
}
export interface ProxyCache {
  routes?: CredentialModels[];
  routesAt: number;
  routeAttemptAt: number;
  routeRetryAt: number;
  routeError?: Error;
  routeOwner?: string;
  routeFetchingUntil?: number;
  routeFlight?: Flight<CredentialModels[]>;
  managementUntil: number;
  managementFailures: number;
  managementError?: Error;
  accounts: Map<string, AccountCache>;
}

export function scopeId(base: string, key: string): string {
  // Isolate credentials without putting the management secret in cache keys or files.
  return `${base.replace(/\/$/, "")}:${createHash("sha256").update(key).digest("hex")}`;
}

interface LockOwner { pid: number; host: string; token: string; at: number }
export interface QuotaLock { current(): boolean; release(): void }
const lockSymbol = Symbol.for("pi-cliproxyapi-quota.locks.v1");
const lockGlobals = globalThis as typeof globalThis & { [key: symbol]: Map<string, string> | undefined };
const installLockCleanup = !lockGlobals[lockSymbol];
const heldLocks = lockGlobals[lockSymbol] ??= new Map<string, string>();

function lockOwner(path: string): LockOwner | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && Number.isSafeInteger(value.pid) && value.pid > 0 &&
      typeof value.host === "string" && value.host.length > 0 && typeof value.token === "string" && value.token.length > 0 &&
      typeof value.at === "number" && Number.isFinite(value.at) ? value as LockOwner : undefined;
  } catch { return undefined; }
}

function releaseQuotaLock(path: string, token: string): void {
  try { if (lockOwner(path)?.token === token) unlinkSync(path); } catch { /* best effort */ }
  if (heldLocks.get(path) === token) heldLocks.delete(path);
}

// Register once even across /reload. SIGKILL cannot run this; dead-PID/age recovery handles it.
if (installLockCleanup) {
  process.on("exit", function releaseQuotaLocks() {
    for (const [path, token] of heldLocks) releaseQuotaLock(path, token);
  });
}

/** Internal disk lock; exported for offline crash/recovery tests. Undefined means busy, not unlocked. */
export async function acquireQuotaLock(path: string, signal?: AbortSignal, waitMs = 2000): Promise<QuotaLock | undefined> {
  const deadline = performance.now() + waitMs;
  const token = randomUUID();
  for (;;) {
    signal?.throwIfAborted();
    let fd: number;
    try { fd = openSync(path, "wx", 0o600); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const stat = statSync(path);
        const owner = lockOwner(path);
        let dead = false;
        if (owner?.host === hostname() && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
          try { process.kill(owner.pid, 0); } catch (e) { dead = (e as NodeJS.ErrnoException).code === "ESRCH"; }
        }
        if (dead || Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          // Recheck identity immediately before moving. Never intentionally delete a replacement lock.
          const latest = statSync(path);
          if (latest.ino === stat.ino && latest.mtimeMs === stat.mtimeMs && lockOwner(path)?.token === owner?.token) {
            const tomb = `${path}.${token}.stale`;
            renameSync(path, tomb);
            const moved = statSync(tomb);
            if (moved.ino !== stat.ino || moved.mtimeMs !== stat.mtimeMs || lockOwner(tomb)?.token !== owner?.token) {
              // A different process replaced it during recovery. Restore exclusively if possible.
              try { linkSync(tomb, path); } catch { /* never overwrite a newer owner */ }
            }
            unlinkSync(tomb);
            continue;
          }
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      if (performance.now() >= deadline) return undefined;
      await sleep(25, undefined, { signal });
      continue;
    }
    heldLocks.set(path, token);
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), token, at: Date.now() } satisfies LockOwner)); }
    catch (err) {
      // Only remove a verifiably owned file. A partial/empty write is recovered by age later.
      releaseQuotaLock(path, token);
      throw err;
    } finally { closeSync(fd); }
    const current = () => lockOwner(path)?.token === token;
    if (signal?.aborted) { releaseQuotaLock(path, token); signal.throwIfAborted(); }
    return { current, release: () => releaseQuotaLock(path, token) };
  }
}

export interface DiskAccount extends Omit<AccountCache, "flight"> { version: 1 }
export interface DiskRoutes {
  version: 1;
  routes?: CredentialModels[];
  routesAt: number;
  routeAttemptAt: number;
  routeRetryAt: number;
  routeError?: string;
  routeOwner?: string;
  routeFetchingUntil?: number;
}
export interface DiskManagement { version: 1; managementUntil: number; managementFailures: number; managementError?: string }
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const accountFile = (index: string) => `accounts/${/^[a-f\d]{16}$/i.test(index) ? index : digest(index)}`;
const finiteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const timestamp = (value: unknown): value is number => finiteNumber(value) && value >= 0 && value <= 8.64e15;

// Persist only documented credential metadata, never extra auth-files fields (tokens, raw content, ...).
function publicRoutes(routes: CredentialModels[]): CredentialModels[] {
  return routes.map(({ credential: c, modelIds }) => ({ credential: {
    id: c.id, name: c.name, provider: c.provider, type: c.type, auth_index: c.auth_index,
    disabled: c.disabled, email: c.email, label: c.label, project_id: c.project_id, account_id: c.account_id, base_url: c.base_url,
  }, modelIds }));
}

function validRoutes(value: unknown): value is CredentialModels[] {
  return Array.isArray(value) && value.every((r) => r && typeof r === "object" && r.credential &&
    typeof r.credential.id === "string" && typeof r.credential.name === "string" && typeof r.credential.auth_index === "string" &&
    ["provider", "type", "email", "label", "project_id", "account_id", "base_url"].every((field) =>
      r.credential[field] === undefined || typeof r.credential[field] === "string") &&
    (r.credential.disabled === undefined || typeof r.credential.disabled === "boolean") &&
    (r.modelIds === null || (Array.isArray(r.modelIds) && r.modelIds.every((id: unknown) => typeof id === "string"))));
}

/** Synchronous read/modify/write inside a short lock; all HTTP work is outside transactions. */
export function createSharedStore(root: string | false, clock: () => number) {
  let disabled = root === false;
  const pathFor = (scope: string, name: string) => join(root || "", digest(scope), `${name}.json`);
  const journalDir = (scope: string, name: string) => join(root || "", digest(scope), "leases", digest(name));
  type DiskState = DiskAccount | DiskRoutes | DiskManagement;
  const deadline = (value: DiskState | undefined, name: string): number => {
    const time = name === "routes" ? (value as DiskRoutes)?.routeAttemptAt : name === "management"
      ? (value as DiskManagement)?.managementUntil : (value as DiskAccount)?.retryAt;
    return timestamp(time) ? time : -Infinity;
  };
  const readFile = (path: string, name: string): DiskState | undefined => {
    try {
      const value = JSON.parse(readFileSync(path, "utf8"));
      const valid = name === "routes" ? validDiskRoutes(value) : name === "management" ? validDiskManagement(value) : validDiskAccount(value);
      return valid ? value : undefined;
    } catch (err) {
      if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return undefined;
    }
  };
  const read = <T>(scope: string, name: string): T | undefined => {
    if (disabled) return undefined;
    try {
      let value = readFile(pathFor(scope, name), name);
      let files: string[] = [];
      try { files = readdirSync(journalDir(scope, name)); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
      for (const file of files.filter((f) => f.endsWith(".json"))) {
        const candidate = readFile(join(journalDir(scope, name), file), name);
        const sameDeadline = deadline(candidate, name) === deadline(value, name);
        const completed = name === "routes"
          ? (candidate as DiskRoutes)?.routeOwner === (value as DiskRoutes)?.routeOwner &&
            !(candidate as DiskRoutes)?.routeFetchingUntil && Boolean((value as DiskRoutes)?.routeFetchingUntil)
          : (candidate as DiskAccount)?.owner === (value as DiskAccount)?.owner &&
            !(candidate as DiskAccount)?.fetchingUntil && Boolean((value as DiskAccount)?.fetchingUntil);
        const newerData = name === "routes" ? ((candidate as DiskRoutes)?.routesAt ?? 0) > ((value as DiskRoutes)?.routesAt ?? 0)
          : name !== "management" && ((candidate as DiskAccount)?.checkedAt ?? 0) > ((value as DiskAccount)?.checkedAt ?? 0);
        if (candidate && (deadline(candidate, name) > deadline(value, name) || (sameDeadline && (completed || newerData)))) value = candidate;
      }
      return value as T | undefined;
    } catch { disabled = true; return undefined; }
  };
  const write = (scope: string, name: string, value: DiskState, current: () => boolean) => {
    const path = pathFor(scope, name);
    const journals = journalDir(scope, name);
    // Per-lease records fence stale writers: even a publication racing with eviction can NEVER
    // erase a newer admission/cooldown. Readers take the maximum across these and the main file.
    // Each publication has a new path, including completion/429 extensions of the same owner.
    // Cleanup of an expired revision therefore cannot unlink a concurrently extended cooldown.
    const recordPath = join(journals, `${randomUUID()}.json`);
    const atomicWrite = (target: string) => {
      const temp = `${target}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
        if (!current()) throw new Error("shared cache lock lost");
        renameSync(temp, target);
        if (!current()) throw new Error("shared cache lock lost");
      } finally { try { unlinkSync(temp); } catch { /* rename succeeded or creation failed */ } }
    };
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    mkdirSync(journals, { recursive: true, mode: 0o700 });
    atomicWrite(recordPath); // Publish the non-overwritable lease BEFORE the convenient main file.
    atomicWrite(path);
    // Bound journal size; never remove unexpired cooldowns. Retain an extra TTL for slow readers.
    for (const file of readdirSync(journals).filter((f) => f.endsWith(".json"))) {
      const old = join(journals, file);
      if (old !== recordPath && deadline(readFile(old, name), name) < clock() - QUOTA_TTL_MS && current()) {
        try { unlinkSync(old); } catch { /* another process may already have pruned it */ }
      }
    }
  };
  const transaction = async <T>(scope: string, name: string, action: (read: <V>(name: string) => V | undefined, write: (name: string, value: DiskState) => void) => T, signal?: AbortSignal): Promise<{ kind: "ok"; value: T } | { kind: "busy" } | { kind: "disabled" }> => {
    signal?.throwIfAborted();
    if (disabled) return { kind: "disabled" };
    let lock: QuotaLock | undefined;
    try {
      const path = join(root || "", digest(scope), "locks", `${name.replaceAll("/", "-")}.lock`);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      lock = await acquireQuotaLock(path, signal);
      if (!lock) return { kind: "busy" };
      signal?.throwIfAborted();
      if (!lock.current()) return { kind: "busy" };
      const value = action(<V>(file: string) => read<V>(scope, file), (file, data) => {
        if (disabled) throw new Error("shared cache unavailable");
        if (!lock!.current()) throw new Error("shared cache lock lost");
        write(scope, file, data, lock!.current);
      });
      if (!lock.current()) return { kind: "busy" };
      return { kind: "ok", value };
    } catch (err) {
      if (signal?.aborted) throw err;
      if ((err as Error).message === "shared cache lock lost") return { kind: "busy" };
      disabled = true; // Unwritable home: preserve the existing in-memory safety net.
      return { kind: "disabled" };
    } finally { lock?.release(); }
  };
  return { read, transaction };
}

function validDiskAccount(disk?: DiskAccount): disk is DiskAccount {
  if (!isRecord(disk) || disk?.version !== 1 || !timestamp(disk.retryAt) || !Number.isSafeInteger(disk.failures) || disk.failures < 0) return false;
  if (disk.windows !== undefined && (!Array.isArray(disk.windows) || !disk.windows.every((w) =>
    w && typeof w.label === "string" && (w.remainingPct === null || finiteNumber(w.remainingPct)) &&
    (w.resetIso === null || typeof w.resetIso === "string") &&
    ["tag", "group", "unit", "model"].every((field) => w[field as keyof Win] === undefined || typeof w[field as keyof Win] === "string") &&
    ["used", "limit"].every((field) => w[field as keyof Win] == null || finiteNumber(w[field as keyof Win]))))) return false;
  if (disk.manualResets !== undefined && (!isRecord(disk.manualResets) ||
    (disk.manualResets.availableCount !== null && !finiteNumber(disk.manualResets.availableCount)) ||
    !Array.isArray(disk.manualResets.expiries) || !disk.manualResets.expiries.every((e) => e && finiteNumber(e.count) &&
      (e.expiresAt === null || typeof e.expiresAt === "string")))) return false;
  if ((disk.checkedAt !== undefined && !timestamp(disk.checkedAt)) ||
    (disk.fetchingUntil !== undefined && !timestamp(disk.fetchingUntil)) ||
    (disk.rateLimited !== undefined && typeof disk.rateLimited !== "boolean") ||
    (disk.owner !== undefined && typeof disk.owner !== "string") ||
    (disk.error !== undefined && typeof disk.error !== "string") ||
    (disk.manualResetsError !== undefined && typeof disk.manualResetsError !== "string")) return false;
  return true;
}

export function mergeAccount(entry: AccountCache, disk?: DiskAccount): void {
  if (!validDiskAccount(disk)) return;
  // A matching lease's completion must replace its pending state even when timestamps are equal.
  if (disk.retryAt < entry.retryAt || ((disk.checkedAt ?? 0) < (entry.checkedAt ?? 0) && disk.retryAt === entry.retryAt)) return;
  // Flight is deliberately not serialized or replaced when another process updates the cache.
  const { version: _version, ...data } = diskAccount(disk);
  Object.assign(entry, data);
}

function validDiskRoutes(disk?: DiskRoutes): disk is DiskRoutes {
  if (!isRecord(disk) || disk?.version !== 1 || !timestamp(disk.routesAt) || !timestamp(disk.routeAttemptAt) || !timestamp(disk.routeRetryAt)) return false;
  if (disk.routes !== undefined && !validRoutes(disk.routes)) return false;
  if ((disk.routeFetchingUntil !== undefined && !timestamp(disk.routeFetchingUntil)) ||
    (disk.routeOwner !== undefined && typeof disk.routeOwner !== "string") ||
    (disk.routeError !== undefined && typeof disk.routeError !== "string")) return false;
  return true;
}

export function mergeRoutes(cache: ProxyCache, disk?: DiskRoutes): void {
  if (!validDiskRoutes(disk)) return;
  if (disk.routeAttemptAt < cache.routeAttemptAt || disk.routesAt < cache.routesAt) return;
  cache.routes = disk.routes === undefined ? cache.routes : publicRoutes(disk.routes);
  cache.routesAt = disk.routesAt;
  cache.routeAttemptAt = disk.routeAttemptAt;
  cache.routeRetryAt = disk.routeRetryAt;
  cache.routeError = disk.routeError ? new Error(disk.routeError) : undefined;
  cache.routeOwner = disk.routeOwner;
  cache.routeFetchingUntil = disk.routeFetchingUntil;
}

function validDiskManagement(disk?: DiskManagement): disk is DiskManagement {
  return Boolean(isRecord(disk) && disk?.version === 1 && timestamp(disk.managementUntil) && Number.isSafeInteger(disk.managementFailures) && disk.managementFailures >= 0 &&
    (disk.managementError === undefined || typeof disk.managementError === "string"));
}

export function mergeManagement(cache: ProxyCache, disk?: DiskManagement): void {
  if (!validDiskManagement(disk)) return;
  if (disk.managementUntil >= cache.managementUntil) {
    cache.managementUntil = disk.managementUntil;
    cache.managementError = disk.managementError ? new Error(disk.managementError) : undefined;
    cache.managementFailures = disk.managementFailures;
  }
}

export function diskManagement(cache: ProxyCache): DiskManagement {
  return { version: 1, managementUntil: cache.managementUntil, managementFailures: cache.managementFailures,
    managementError: cache.managementError?.message };
}

export function diskAccount(entry: AccountCache): DiskAccount {
  return { version: 1, windows: entry.windows, manualResets: entry.manualResets,
    manualResetsError: entry.manualResetsError, checkedAt: entry.checkedAt, retryAt: entry.retryAt,
    failures: entry.failures, error: entry.error, rateLimited: entry.rateLimited,
    owner: entry.owner, fetchingUntil: entry.fetchingUntil };
}
export function diskRoutes(cache: ProxyCache): DiskRoutes {
  return { version: 1, routes: cache.routes && publicRoutes(cache.routes), routesAt: cache.routesAt,
    routeAttemptAt: cache.routeAttemptAt, routeRetryAt: cache.routeRetryAt, routeError: cache.routeError?.message,
    routeOwner: cache.routeOwner, routeFetchingUntil: cache.routeFetchingUntil };
}
