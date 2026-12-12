import type { Win } from "../types.ts";
import { BEARER, proxyCall, type Adapter } from "./adapter.ts";
import { firstIso, toNum } from "./parse.ts";

// ---- kimi (VERIFIED): GET api.kimi.com/coding/v1/usages ----
// Real shape: top-level `usage` = weekly quota; `limits[].detail` = per-window quota
// with `limits[].window.{duration,timeUnit}` (e.g. 300 minutes = the 5h window).
export const kimiAdapter: Adapter = {
  verified: true,
  async fetch(base, key, cred, signal) {
    const authIndex = cred.auth_index as string;
    const body = await proxyCall(base, key, {
      authIndex, method: "GET", url: "https://api.kimi.com/coding/v1/usages", header: { ...BEARER },
    }, signal);
    const data = JSON.parse(body) as {
      usage?: Record<string, unknown>;
      limits?: Array<{ window?: { duration?: unknown; timeUnit?: unknown }; detail?: Record<string, unknown> }>;
    };
    const wins: Win[] = [];
    const push = (label: string, d: Record<string, unknown> | undefined): void => {
      const remaining = toNum(d?.remaining);
      const limit = toNum(d?.limit);
      if (remaining === null || limit === null || limit <= 0) return;
      wins.push({
        label,
        remainingPct: Math.max(0, Math.min(100, (remaining / limit) * 100)),
        resetIso: firstIso(d?.resetTime, d?.reset_at, d?.resetAt, d?.reset_time),
      });
    };
    push("weekly", data.usage);
    for (const l of data.limits ?? []) {
      const mins = String(l.window?.timeUnit ?? "").includes("MINUTE") ? toNum(l.window?.duration) : null;
      const label = mins === null ? "window" : mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
      push(label, l.detail);
    }
    return wins;
  },
};
