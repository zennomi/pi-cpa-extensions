/** Timing policy shared by the quota client, shared store and extension. */

export const QUOTA_TTL_MS = 5 * 60_000;
export const FORCE_FLOOR_MS = 30_000;
export const ROUTING_THROTTLE_MS = 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;

// Locks protect short, synchronous disk transactions only — never network requests.
export const LOCK_STALE_MS = 10_000;
export const FETCH_LEASE_MS = 60_000;
export const SHARED_POLL_MS = 10_000;
