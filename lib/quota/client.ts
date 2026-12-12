/**
 * Quota client: local routing discovery separated from rate-limited upstream quota fetches, with
 * in-process single-flight, cross-process admission leases, 429/Retry-After backoff and cooldowns.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { agentDir } from "../cpa/config.ts";
import { retryAfterMs, type CpaHttpError } from "../cpa/management.ts";
import { adapterFor } from "./adapters/index.ts";
import { FETCH_LEASE_MS, FORCE_FLOOR_MS, MAX_BACKOFF_MS, QUOTA_TTL_MS, ROUTING_THROTTLE_MS, SHARED_POLL_MS } from "./constants.ts";
import { accountName, discoverCredentialModels, listCredentials, listOpenAICompat, providerKey } from "./credentials.ts";
import { formatReset, quotaFooter, renderManualResets, renderWindows } from "./render.ts";
import {
  accountFile, createSharedStore, diskAccount, diskRoutes, mergeAccount, mergeManagement, mergeRoutes, scopeId,
  type AccountCache, type DiskAccount, type DiskManagement, type DiskRoutes, type Flight, type ProxyCache,
} from "./store.ts";
import type { AuthFile, CredentialModels, FooterTheme, ManualResets, ModelHint, QuotaSnapshot, QuotaStatus, Win } from "./types.ts";

function joinFlight<T>(flight: Flight<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  flight.users++;
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (error: unknown, value?: T, aborted = false) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", onAbort);
      flight.users--;
      if (aborted && flight.users === 0) flight.controller.abort();
      if (error !== undefined) reject(error);
      else resolve(value as T);
    };
    const onAbort = () => finish(signal?.reason ?? new DOMException("Aborted", "AbortError"), undefined, true);
    signal?.addEventListener("abort", onAbort, { once: true });
    flight.promise.then((value) => finish(undefined, value), (error) => finish(error));
    if (signal?.aborted) onAbort();
  });
}

export const NO_CREDENTIALS = "NO_CRED";
export const NO_MANAGEMENT_KEY = "NO_KEY";

export interface CollectOptions { force?: boolean }
export interface QuotaResult { blocks: string[]; snapshot: QuotaSnapshot }

export interface QuotaClient {
  routing(base: string, key: string, signal?: AbortSignal, refresh?: boolean): Promise<CredentialModels[]>;
  snapshot(base: string, key: string, routes: CredentialModels[]): QuotaSnapshot;
  collect(base: string, key: string, now?: number, signal?: AbortSignal, opts?: CollectOptions): Promise<QuotaResult>;
}

/** Separate local routing discovery from rate-limited upstream quota, with per-auth admission control. */
export function createQuotaClient(
  options: { now?: () => number; random?: () => number; cacheDir?: string | false } = {},
  caches = new Map<string, ProxyCache>(),
): QuotaClient {
  const clock = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const store = createSharedStore(options.cacheDir ?? join(agentDir(), "cache", "cliproxyapi-quota"), clock);
  const cacheFor = (base: string, key: string): ProxyCache => {
    const id = scopeId(base, key);
    let cache = caches.get(id);
    if (!cache) {
      cache = { routesAt: 0, routeAttemptAt: -Infinity, routeRetryAt: 0, managementUntil: 0, managementFailures: 0, accounts: new Map() };
      caches.set(id, cache);
    }
    return cache;
  };
  const backoff = (failures: number) => Math.min(MAX_BACKOFF_MS, QUOTA_TTL_MS * 2 ** Math.min(8, failures - 1) * (1 + random() * 0.2));
  const managementFailure = async (base: string, key: string, cache: ProxyCache, error: CpaHttpError) => {
    if (error.scope !== "management" || error.status !== 429) return;
    let updated = false;
    const update = () => {
      cache.managementFailures++;
      cache.managementError = error;
      cache.managementUntil = Math.max(cache.managementUntil, clock() + Math.max(backoff(cache.managementFailures), retryAfterMs(error.retryAfter, clock()) ?? 0));
      updated = true;
    };
    await store.transaction(scopeId(base, key), "management", (read, write) => {
      mergeManagement(cache, read<DiskManagement>("management"));
      update();
      write("management", { version: 1, managementUntil: cache.managementUntil,
        managementFailures: cache.managementFailures, managementError: cache.managementError?.message } satisfies DiskManagement);
    });
    if (!updated) update();
  };
  const managementSuccess = async (base: string, key: string, cache: ProxyCache) => {
    if (cache.managementUntil > clock()) return;
    if (cache.managementFailures === 0) return;
    cache.managementFailures = 0;
    await store.transaction(scopeId(base, key), "management", (read, write) => {
      mergeManagement(cache, read<DiskManagement>("management"));
      if (cache.managementUntil > clock()) return;
      cache.managementFailures = 0;
      write("management", { version: 1, managementUntil: cache.managementUntil,
        managementFailures: 0, managementError: cache.managementError?.message } satisfies DiskManagement);
    });
  };
  const accountStatus = (cache: ProxyCache, entry?: AccountCache): QuotaStatus => {
    const managementBlocked = cache.managementUntil > clock();
    const error = managementBlocked ? cache.managementError?.message : entry?.error;
    return {
      checkedAt: entry?.checkedAt, error, manualResetsError: entry?.manualResetsError,
      nextFetchAt: Math.max(entry?.retryAt ?? 0, cache.managementUntil) || undefined,
      rateLimited: managementBlocked || entry?.rateLimited,
      pendingElsewhere: Boolean((entry?.fetchingUntil ?? 0) > clock() && !entry?.flight),
      retryAt: error ? Math.max(entry?.retryAt ?? 0, managementBlocked ? cache.managementUntil : 0) : undefined,
      stale: Boolean(entry?.windows && (error || clock() - (entry.checkedAt ?? 0) >= QUOTA_TTL_MS)),
    };
  };

  async function routing(base: string, key: string, signal?: AbortSignal, refresh = false): Promise<CredentialModels[]> {
    signal?.throwIfAborted();
    base = base.replace(/\/$/, "");
    const cache = cacheFor(base, key);
    if (cache.routeFlight && !cache.routeFlight.controller.signal.aborted) return joinFlight(cache.routeFlight, signal);
    const scope = scopeId(base, key);
    mergeManagement(cache, store.read<DiskManagement>(scope, "management"));
    mergeRoutes(cache, store.read<DiskRoutes>(scope, "routes"));
    if (cache.managementUntil > clock()) {
      if (cache.routes) return cache.routes;
      throw cache.managementError ?? new Error("management cooldown active");
    }
    if (cache.routes && ((!refresh && clock() - cache.routesAt < QUOTA_TTL_MS) || clock() - cache.routeAttemptAt < ROUTING_THROTTLE_MS)) return cache.routes;
    if ((cache.routeFetchingUntil ?? 0) > clock()) return cache.routes ?? [];
    if (cache.routeRetryAt > clock()) {
      if (cache.routes) return cache.routes;
      throw cache.routeError ?? new Error("routing refresh pending");
    }
    const controller = new AbortController();
    const owner = randomUUID();
    let admitted = false;
    const due = () => cache.managementUntil <= clock() && cache.routeRetryAt <= clock() &&
      (cache.routeFetchingUntil ?? 0) <= clock() && (!cache.routes ||
        ((refresh || clock() - cache.routesAt >= QUOTA_TTL_MS) && clock() - cache.routeAttemptAt >= ROUTING_THROTTLE_MS));
    const reserve = () => {
      cache.routeAttemptAt = clock();
      cache.routeRetryAt = clock() + ROUTING_THROTTLE_MS;
      cache.routeFetchingUntil = clock() + FETCH_LEASE_MS;
      cache.routeOwner = owner;
    };
    const flight: Flight<CredentialModels[]> = { controller, users: 0, promise: Promise.resolve().then(async () => {
      try {
        const decision = await store.transaction(scope, "routes", (read, write) => {
          mergeManagement(cache, read<DiskManagement>("management"));
          mergeRoutes(cache, read<DiskRoutes>("routes"));
          if (!due()) return false;
          reserve();
          write("routes", diskRoutes(cache));
          return true;
        }, controller.signal);
        if (decision.kind === "busy" || (decision.kind === "ok" && !decision.value)) {
          mergeRoutes(cache, store.read<DiskRoutes>(scope, "routes"));
          if (decision.kind === "busy" && !cache.routes) cache.routeFetchingUntil = clock() + SHARED_POLL_MS;
          return cache.routes ?? [];
        }
        if (decision.kind === "disabled") {
          if (cache.routeOwner !== owner && !due()) return cache.routes ?? [];
          reserve();
        }
        admitted = true;
        controller.signal.throwIfAborted();
        const [creds, compatRoutes] = await Promise.all([
          listCredentials(base, key, controller.signal), listOpenAICompat(base, key, controller.signal),
        ]);
        controller.signal.throwIfAborted();
        const oauthRoutes = await discoverCredentialModels(base, key, creds, controller.signal);
        controller.signal.throwIfAborted();
        const seen = new Set<string>();
        const routes = [...oauthRoutes, ...compatRoutes].filter(({ credential }) => {
          const index = credential.auth_index as string;
          if (seen.has(index)) return false;
          seen.add(index);
          return true;
        });
        cache.routes = routes;
        cache.routesAt = clock();
        cache.routeRetryAt = 0;
        cache.routeError = undefined;
        return routes;
      } catch (err) {
        if (!controller.signal.aborted) {
          cache.routeError = err as Error;
          cache.routeRetryAt = clock() + ROUTING_THROTTLE_MS;
          await managementFailure(base, key, cache, err as CpaHttpError);
        }
        throw err;
      }
    }).finally(async () => {
      if (admitted) {
        cache.routeFetchingUntil = undefined;
        await store.transaction(scope, "routes", (read, write) => {
          const disk = read<DiskRoutes>("routes");
          if (disk?.routeOwner === owner) write("routes", diskRoutes(cache));
          else mergeRoutes(cache, disk);
        });
      }
      if (cache.routeFlight === flight) cache.routeFlight = undefined;
    }) };
    cache.routeFlight = flight;
    return joinFlight(flight, signal);
  }

  function snapshot(base: string, key: string, routes: CredentialModels[]): QuotaSnapshot {
    const cache = cacheFor(base, key);
    const scope = scopeId(base, key);
    mergeManagement(cache, store.read<DiskManagement>(scope, "management"));
    if (!cache.routeFlight) mergeRoutes(cache, store.read<DiskRoutes>(scope, "routes"));
    // Discovery may complete while a long collection is still fetching account quotas.
    // Never publish an older credential list over a newer registry result.
    routes = cache.routes ?? routes;
    const windows = new Map<string, Win[]>();
    const manualResets = new Map<string, ManualResets>();
    const statuses = new Map<string, QuotaStatus>();
    for (const { credential } of routes) {
      const index = credential.auth_index as string;
      let entry = cache.accounts.get(index);
      if (!entry) { entry = { retryAt: 0, failures: 0 }; cache.accounts.set(index, entry); }
      if (!entry.flight) mergeAccount(entry, store.read<DiskAccount>(scope, accountFile(index)));
      if (entry?.windows) windows.set(index, entry.windows);
      if (entry?.manualResets) manualResets.set(index, entry.manualResets);
      statuses.set(index, accountStatus(cache, entry));
    }
    return { base: base.replace(/\/$/, ""), routes, windows, manualResets, statuses,
      routingPending: (cache.routeFetchingUntil ?? 0) > clock() };
  }

  async function quota(base: string, key: string, cred: AuthFile, signal?: AbortSignal, force = false): Promise<void> {
    signal?.throwIfAborted();
    const cache = cacheFor(base, key);
    const index = cred.auth_index as string;
    if (cache.routes && !cache.routes.some((r) => r.credential.auth_index === index && !r.credential.disabled)) return;
    let entry = cache.accounts.get(index);
    if (!entry) { entry = { retryAt: 0, failures: 0 }; cache.accounts.set(index, entry); }
    if (entry.flight && !entry.flight.controller.signal.aborted) return joinFlight(entry.flight, signal);
    const scope = scopeId(base, key);
    const file = accountFile(index);
    mergeManagement(cache, store.read<DiskManagement>(scope, "management"));
    mergeAccount(entry, store.read<DiskAccount>(scope, file));
    const account = entry;
    const blocked = () => {
      const now = clock();
      // Non-429 retryAt is the durable admission time + TTL, shared across processes.
      // Force shortens only that spacing, never a live lease or a cooldown.
      return cache.managementUntil > now || (account.fetchingUntil ?? 0) > now ||
        (force && !account.rateLimited
          ? now < account.retryAt - QUOTA_TTL_MS + FORCE_FLOOR_MS
          : account.retryAt > now);
    };
    if (blocked()) return;
    const controller = new AbortController();
    const owner = randomUUID();
    let admitted = false;
    const flight: Flight<void> = { controller, users: 0, promise: Promise.resolve().then(async () => {
      try {
        const reservation = () => diskAccount({ ...account, owner,
          retryAt: clock() + QUOTA_TTL_MS, fetchingUntil: clock() + FETCH_LEASE_MS });
        const decision = await store.transaction(scope, file, (read, write) => {
          mergeManagement(cache, read<DiskManagement>("management"));
          mergeAccount(account, read<DiskAccount>(file));
          if (blocked()) return false;
          const lease = reservation();
          write(file, lease); // Durable admission BEFORE HTTP; crash still counts toward spacing.
          mergeAccount(account, lease);
          return true;
        }, controller.signal);
        if (decision.kind === "busy" || (decision.kind === "ok" && !decision.value)) {
          mergeAccount(account, store.read<DiskAccount>(scope, file));
          return;
        }
        if (decision.kind === "disabled") {
          if (blocked()) return;
          mergeAccount(account, reservation());
        }
        admitted = true;
        controller.signal.throwIfAborted();
        const adapter = adapterFor(cred);
        if (!adapter) return;
        const wins = await adapter.fetch(base, key, cred, controller.signal);
        controller.signal.throwIfAborted();
        account.windows = wins;
        account.checkedAt = clock();
        // Keep admission-based spacing; completion latency must not add another TTL.
        const fetchResets = adapter.fetchManualResets;
        if (fetchResets) {
          try {
            controller.signal.throwIfAborted();
            const resets = await fetchResets(base, key, cred, controller.signal);
            controller.signal.throwIfAborted();
            account.manualResets = resets;
            account.manualResetsError = undefined;
          } catch (err) {
            account.manualResetsError = controller.signal.aborted ? "refresh interrupted" : (err as Error).message;
            // Optional metadata failures must not discard successful quota windows.
            // 429s still enter the normal per-auth/proxy cooldown path below.
            if (controller.signal.aborted || (err as CpaHttpError).status === 429) throw err;
          }
        }
        account.failures = 0;
        account.error = undefined;
        account.rateLimited = false;
        await managementSuccess(base, key, cache);
      } catch (err) {
        if (controller.signal.aborted) {
          account.error = "refresh interrupted";
          throw err;
        }
        const error = err as CpaHttpError;
        account.error = error.message;
        account.rateLimited = error.status === 429;
        if (account.rateLimited) {
          account.failures++;
          account.retryAt = clock() + Math.max(backoff(account.failures), retryAfterMs(error.retryAfter, clock()) ?? 0);
        }
        await managementFailure(base, key, cache, error);
      }
    }).finally(async () => {
      if (admitted) {
        account.fetchingUntil = undefined;
        // No subscriber signal: cancellation must not discard admission/cooldown or successful windows.
        await store.transaction(scope, file, (read, write) => {
          const disk = read<DiskAccount>(file);
          if (disk?.owner === owner) write(file, diskAccount(account));
          else mergeAccount(account, disk); // Late completion cannot overwrite a newer lease.
        });
      }
      if (account.flight === flight) account.flight = undefined;
    }) };
    account.flight = flight;
    return joinFlight(flight, signal);
  }

  async function collect(base: string, key: string, now = clock(), signal?: AbortSignal, { force }: CollectOptions = {}): Promise<QuotaResult> {
    base = base.replace(/\/$/, "");
    const routes = await routing(base, key, signal, force);
    signal?.throwIfAborted();
    const known = routes.map((r) => r.credential).filter((c) => adapterFor(c))
      .sort((a, b) => (providerKey(a) === "claude" ? 0 : 1) - (providerKey(b) === "claude" ? 0 : 1));
    if (!known.length) {
      const result = snapshot(base, key, routes);
      if (result.routingPending) return { blocks: ["Routing refresh pending in another session"], snapshot: result };
      throw new Error(NO_CREDENTIALS);
    }
    for (const cred of known) {
      signal?.throwIfAborted();
      await quota(base, key, cred, signal, force);
    }
    signal?.throwIfAborted();
    const result = snapshot(base, key, routes);
    const blocks: string[] = [];
    for (const cred of known) {
      const index = cred.auth_index as string;
      const pk = providerKey(cred);
      const adapter = adapterFor(cred)!;
      const status = result.statuses?.get(index);
      const wins = result.windows.get(index);
      const heading = `● ${accountName(cred)} [${pk}]${adapter.verified ? "" : " (unverified)"}`;
      blocks.push(heading + (status?.stale ? " (cached, stale)" : ""));
      if (wins) blocks.push(...renderWindows(wins, now));
      const resets = result.manualResets?.get(index);
      if (resets) blocks.push(...renderManualResets(resets, now, Boolean(status?.stale || status?.manualResetsError)));
      else if (adapter.fetchManualResets && !status?.manualResetsError) {
        // Reload can inherit quota-only cache entries from an older extension.
        // Show the missing metadata explicitly; never bypass admission/cooldown to fill it.
        const refreshAt = status?.nextFetchAt;
        const wait = refreshAt && refreshAt > now ? ` · ${formatReset(new Date(refreshAt).toISOString(), now).replace("resets", "refresh")}` : "";
        blocks.push(`  Manual resets: n/a (pending refresh)${wait}`);
      }
      if (status?.manualResetsError) blocks.push(`  Manual resets unavailable: ${status.manualResetsError}`);
      if (status?.error) blocks.push(`  failed: ${status.error}${status.retryAt ? ` · ${formatReset(new Date(status.retryAt).toISOString(), now).replace("resets", "retry")}` : ""}`);
      else if (!wins) blocks.push("  (quota refresh pending)");
    }
    return { blocks, snapshot: result };
  }
  return { routing, snapshot, collect };
}

// L1 survives /reload; L2 shares sanitized quota/routing data and cooldowns across processes.
const cacheSymbol = Symbol.for("pi-cliproxyapi-quota.cache.v1");
const processCache = globalThis as typeof globalThis & { [key: symbol]: Map<string, ProxyCache> | undefined };
export const defaultQuotaClient = createQuotaClient({}, processCache[cacheSymbol] ??= new Map());

export async function collectQuota(
  base: string, key: string, now = Date.now(), selectedAuthIndex?: string | null,
  theme?: FooterTheme, model?: ModelHint, options: { signal?: AbortSignal; client?: QuotaClient } = {},
): Promise<{ blocks: string[]; footer: string; snapshot: QuotaSnapshot }> {
  const result = await (options.client ?? defaultQuotaClient).collect(base, key, now, options.signal);
  return { ...result, footer: quotaFooter(result.snapshot, model, selectedAuthIndex, now, theme) };
}
