import { managementPost } from "../../cpa/management.ts";
import type { Win } from "../types.ts";
import type { Adapter } from "./adapter.ts";
import { firstIso, toNum } from "./parse.ts";

// ---- kiro (VERIFIED): POST /v0/management/quota/fetch ----
export function kiroWindowLabel(groupName: string, windowName: string): string {
  const g = groupName.trim().toLowerCase();
  const w = windowName.trim().toLowerCase();
  if ((g === "credits" || g === "credit" || !g) && (w === "plan" || w === "monthly" || !w)) {
    return "monthly credits";
  }
  if (g === "credits" || g === "credit") {
    return w ? `credits · ${w}` : "monthly credits";
  }
  return w ? `${groupName} · ${windowName}` : groupName || "monthly credits";
}

export function parseKiroUsage(body: string | Record<string, unknown>): Win[] {
  const data = (typeof body === "string" ? JSON.parse(body) : body) as {
    summary?: Array<{ key?: unknown; label?: unknown; value?: unknown; unit?: unknown }>;
    groups?: Array<{ displayName?: unknown; display_name?: unknown; buckets?: Array<Record<string, unknown>> }>;
    error?: unknown;
  };
  if (typeof data.error === "string" && data.error) {
    throw new Error(data.error);
  }
  const summary = data.summary ?? [];
  const wins: Win[] = [];
  let bucketIndex = 0;

  for (const g of data.groups ?? []) {
    const gname = String(g.displayName ?? g.display_name ?? "").trim() || "Credits";
    for (const b of g.buckets ?? []) {
      const frac = toNum(b.remainingFraction ?? b.remaining_fraction);
      let used = toNum(summary.find((s) => s.key === `used_${bucketIndex}`)?.value);
      let limit = toNum(summary.find((s) => s.key === `limit_${bucketIndex}`)?.value);
      let unit = String(
        summary.find((s) => s.key === `used_${bucketIndex}` || s.key === `limit_${bucketIndex}`)?.unit ?? "",
      ).trim();

      if ((used === null || limit === null) && typeof b.description === "string") {
        const m = b.description.match(/^\s*([\d.]+)\s*\/\s*([\d.]+)(?:\s+(.+))?\s*$/);
        if (m) {
          if (used === null) used = toNum(m[1]);
          if (limit === null) limit = toNum(m[2]);
          if (!unit && m[3]) unit = m[3].trim();
        }
      }

      let remainingPct: number | null = null;
      if (frac !== null) {
        remainingPct = Math.max(0, Math.min(100, frac * 100));
      } else if (used !== null && limit !== null && limit > 0) {
        remainingPct = Math.max(0, Math.min(100, ((limit - used) / limit) * 100));
      }

      if (remainingPct !== null) {
        const windowName = String(b.window ?? "").trim();
        wins.push({
          label: kiroWindowLabel(gname, windowName),
          remainingPct,
          resetIso: firstIso(b.resetTime, b.reset_time, b.reset),
          group: gname,
          ...(used !== null ? { used } : {}),
          ...(limit !== null ? { limit } : {}),
          ...(unit ? { unit } : {}),
        });
      }
      bucketIndex++;
    }
  }
  return wins;
}

export const kiroAdapter: Adapter = {
  verified: true,
  async fetch(base, key, cred, signal) {
    const authIndex = cred.auth_index as string;
    const res = await managementPost<Record<string, unknown>>(base, key, "quota/fetch", {
      auth_index: authIndex,
    }, { signal });
    return parseKiroUsage(res);
  },
};
