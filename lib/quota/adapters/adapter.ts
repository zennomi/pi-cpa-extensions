import { CpaHttpError, managementApiCall, retryAfterHeader } from "../../cpa/management.ts";
import type { AuthFile, ManualResets, Win } from "../types.ts";

/** One provider's quota reader. Every request goes through the proxy; pi never sees OAuth tokens. */
export interface Adapter {
  verified: boolean;
  fetch: (base: string, key: string, cred: AuthFile, signal?: AbortSignal) => Promise<Win[]>;
  fetchManualResets?: (base: string, key: string, cred: AuthFile, signal?: AbortSignal) => Promise<ManualResets>;
}

// Run one upstream request through the management api-call proxy; returns raw body text.
// The proxy substitutes $TOKEN$ in headers with the stored OAuth bearer for authIndex.
export async function proxyCall(
  base: string,
  key: string,
  req: { authIndex: string; method: string; url: string; header?: Record<string, string>; body?: string },
  signal?: AbortSignal,
): Promise<string> {
  const out = await managementApiCall(base, key, req, { signal });
  if (out.status_code < 200 || out.status_code >= 300) {
    throw new CpaHttpError(out.status_code, "upstream", retryAfterHeader(out.header));
  }
  return out.body;
}

export const BEARER = { Authorization: "Bearer $TOKEN$" };
