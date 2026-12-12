import { BEARER, proxyCall, type Adapter } from "./adapter.ts";
import { toNum } from "./parse.ts";

// ---- xai / grok (UNVERIFIED): GET api.x.ai/v1/me (mostly account health) ----
export const xaiAdapter: Adapter = {
  verified: false,
  async fetch(base, key, cred, signal) {
    const authIndex = cred.auth_index as string;
    const body = await proxyCall(base, key, {
      authIndex, method: "GET", url: "https://api.x.ai/v1/me", header: { ...BEARER, accept: "application/json" },
    }, signal);
    const data = JSON.parse(body) as Record<string, unknown>;
    const p = toNum(data.usagePercent ?? data.usage_percent ?? data.creditUsagePercent);
    return p === null ? [] : [{ label: "usage", remainingPct: Math.max(0, 100 - p), resetIso: null }];
  },
};
