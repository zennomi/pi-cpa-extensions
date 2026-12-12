import type { ManualResets, Win } from "../types.ts";
import { BEARER, proxyCall, type Adapter } from "./adapter.ts";
import { firstIso, record, resetCount, resetExpiry, toNum } from "./parse.ts";

/** Only available Codex rate-limit reset credits, not consumed/other credit types. */
export function parseCodexManualResets(body: string): ManualResets {
  const data = record(JSON.parse(body));
  if (!data || !["credits", "available_count", "availableCount", "applicable_available_count", "applicableAvailableCount"].some((key) => key in data) ||
    (data.credits !== undefined && !Array.isArray(data.credits))) {
    throw new Error("Invalid Codex manual reset response");
  }
  const expiries: ManualResets["expiries"] = [];
  for (const value of (data.credits as unknown[] | undefined) ?? []) {
    const credit = record(value);
    if (!credit || (credit.reset_type ?? credit.resetType) !== "codex_rate_limits" || credit.status !== "available") continue;
    expiries.push({ expiresAt: resetExpiry(credit.expires_at ?? credit.expiresAt), count: 1 });
  }
  return {
    availableCount: resetCount(data.available_count ?? data.availableCount) ?? (Array.isArray(data.credits) ? expiries.length : null),
    expiries,
  };
}

// ---- codex (VERIFIED): GET chatgpt.com/backend-api/wham/usage ----
export function codexWindowLabel(slot: string, winSecs: number | null): string {
  if (winSecs !== null && winSecs > 0) {
    if (winSecs === 18_000) return "5h";
    if (winSecs === 604_800) return "weekly";
    if (winSecs % 86_400 === 0) {
      const d = winSecs / 86_400;
      return d === 7 ? "weekly" : `${d}d`;
    }
    if (winSecs % 3_600 === 0) return `${winSecs / 3_600}h`;
    if (winSecs % 60 === 0) return `${winSecs / 60}m`;
    return `${winSecs}s`;
  }
  if (slot === "primary") return "5h";
  if (slot === "secondary") return "weekly";
  return slot;
}

export function parseCodexUsage(body: string, now = Date.now()): Win[] {
  const data = JSON.parse(body) as Record<string, unknown>;
  const wins: Win[] = [];
  let rl = data.rate_limit as Record<string, unknown> | undefined;
  if (!rl || typeof rl !== "object") {
    rl = (data.rate_limits ?? data) as Record<string, unknown>;
  }
  const limitReached = rl.limit_reached === true || rl.limitReached === true || rl.allowed === false;
  for (const [slot, legacy] of [
    ["primary_window", "primary"],
    ["secondary_window", "secondary"],
  ] as const) {
    const r = (rl[slot] ?? rl[legacy]) as Record<string, unknown> | null | undefined;
    if (!r || typeof r !== "object") continue;
    const up = toNum(r.used_percent ?? r.usedPercent);
    if (up === null) continue;
    const secs = toNum(
      r.reset_after_seconds ??
      r.resets_in_seconds ??
      r.resetsInSeconds ??
      r.resetAfterSeconds,
    );
    let resetIso: string | null = null;
    if (secs !== null && secs >= 0) {
      resetIso = new Date(now + secs * 1000).toISOString();
    } else {
      const at = r.reset_at ?? r.resets_at ?? r.resetAt ?? r.resetsAt;
      const atNum = toNum(at);
      if (atNum !== null && atNum > 0) {
        const ms = atNum < 1e11 ? atNum * 1000 : atNum;
        resetIso = new Date(ms).toISOString();
      } else {
        resetIso = firstIso(at);
      }
    }
    const winSecs = toNum(r.limit_window_seconds ?? r.limitWindowSeconds);
    const slotName = slot.replace(/_window$/, "");
    const label = codexWindowLabel(slotName, winSecs);
    const winLimitReached =
      r.limit_reached === true ||
      r.limitReached === true ||
      r.allowed === false ||
      (limitReached && up >= 100);
    const tag = winLimitReached ? "limit reached" : undefined;
    wins.push({
      label,
      remainingPct: Math.max(0, 100 - up),
      resetIso,
      ...(tag ? { tag } : {}),
    });
  }
  if (limitReached && wins.length > 0 && !wins.some((w) => w.tag)) {
    wins[0].tag = rl.allowed === false && rl.limit_reached !== true ? "blocked" : "limit reached";
  }
  const credsObj = (typeof data.credits === "object" && data.credits !== null ? data.credits : {}) as Record<string, unknown>;
  const bp = toNum(
    data.creditUsagePercent ??
    data.credit_usage_percent ??
    data.usagePercent ??
    data.usage_percent ??
    credsObj.used_percent ??
    credsObj.usedPercent,
  );
  if (bp !== null) {
    const cp = (data.currentPeriod ?? data.current_period) as Record<string, unknown> | undefined;
    const credsLimitReached = credsObj.overage_limit_reached === true || bp >= 100;
    wins.push({
      label: "credits",
      remainingPct: Math.max(0, 100 - bp),
      resetIso: firstIso(cp?.end),
      ...(credsLimitReached ? { tag: "limit reached" } : {}),
    });
  }
  return wins;
}

export const codexAdapter: Adapter = {
  verified: true,
  async fetchManualResets(base, key, cred, signal) {
    return parseCodexManualResets(await proxyCall(base, key, {
      authIndex: cred.auth_index as string, method: "GET",
      url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
      header: {
        ...BEARER, "Content-Type": "application/json", Accept: "application/json",
        "User-Agent": "codex_cli_rs/0.76.0 (Debian 13.0.0; x86_64) WindowsTerminal",
        "OpenAI-Beta": "codex-1", Originator: "Codex Desktop",
        ...(cred.account_id ? { "Chatgpt-Account-Id": cred.account_id } : {}),
      },
    }, signal));
  },
  async fetch(base, key, cred, signal) {
    const authIndex = cred.auth_index as string;
    const body = await proxyCall(base, key, {
      authIndex,
      method: "GET",
      url: "https://chatgpt.com/backend-api/wham/usage",
      header: {
        ...BEARER,
        "Content-Type": "application/json",
        "User-Agent": "codex_cli_rs/0.76.0 (Debian 13.0.0; x86_64) WindowsTerminal",
      },
    }, signal);
    return parseCodexUsage(body);
  },
};
