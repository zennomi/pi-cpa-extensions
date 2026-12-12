import { firstString } from "../../cpa/util.ts";
import type { ManualResets, Win } from "../types.ts";
import { BEARER, proxyCall, type Adapter } from "./adapter.ts";
import { firstIso, record, resetCount, toNum, resetExpiry } from "./parse.ts";

/** Read-only Claude banked grants; never claim/spend a reset. */
export function parseClaudeManualResets(body: string): ManualResets {
  const program = record(record(JSON.parse(body))?.cedar_ember);
  if (!program || typeof program.eligible !== "boolean" || (program.grants !== undefined && !Array.isArray(program.grants))) {
    throw new Error("Invalid Claude manual reset response");
  }
  const expiries: ManualResets["expiries"] = [];
  let availableCount = 0;
  for (const value of (program.grants as unknown[] | undefined) ?? []) {
    const grant = record(value);
    const left = resetCount(grant?.resets_left);
    const total = resetCount(grant?.resets_total);
    if (left === null || total === null || left > total) throw new Error("Invalid Claude manual reset grant");
    availableCount += left;
    if (left > 0) expiries.push({ expiresAt: resetExpiry(grant?.ends_at), count: left });
  }
  return { availableCount, expiries };
}

// ---- claude (VERIFIED): GET api.anthropic.com/api/oauth/usage ----
const CLAUDE_WEEKLY_LABEL = "7-day (weekly)";
const FABLE_SCOPE = "fable";
const CLAUDE_WINDOWS: Array<[key: string, label: string, model?: string]> = [
  ["five_hour", "5-hour (session)"],
  ["seven_day", CLAUDE_WEEKLY_LABEL],
  ["seven_day_oauth_apps", "7-day OAuth apps"],
  ["seven_day_opus", "7-day Opus"],
  ["seven_day_sonnet", "7-day Sonnet"],
  ["seven_day_cowork", "7-day Cowork"],
  ["iguana_necktie", "7-day Fable", FABLE_SCOPE],
];

/** Claude legacy windows plus the model-scoped limits returned by newer usage APIs. */
export function parseClaudeUsage(body: string): Win[] {
  const usage = record(JSON.parse(body));
  if (!usage) throw new Error("Invalid Claude usage response");
  const wins: Win[] = [];
  for (const [key, label, model] of CLAUDE_WINDOWS) {
    const window = record(usage[key]);
    const used = toNum(window?.utilization);
    if (!window || used === null) continue;
    wins.push({ label, remainingPct: Math.max(0, 100 - used), resetIso: firstIso(window.resets_at), ...(model && { model }) });
  }
  for (const value of Array.isArray(usage.limits) ? usage.limits : []) {
    const limit = record(value);
    if (limit?.kind !== "weekly_scoped") continue;
    const name = firstString(record(record(limit.scope)?.model)?.display_name);
    const percent = toNum(typeof limit.percent === "string" ? firstString(limit.percent) : limit.percent);
    if (!name || percent === null) continue;
    const model = name.toLowerCase();
    if (wins.some((w) => w.model === model)) continue;
    wins.push({ label: `7-day ${name}`, remainingPct: Math.max(0, 100 - percent),
      resetIso: firstIso(limit.resets_at), model });
  }
  // Keep the Fable-specific weekly immediately beside the overall weekly in /quota.
  const fable = wins.findIndex((w) => w.model === FABLE_SCOPE);
  if (fable >= 0) {
    const [window] = wins.splice(fable, 1);
    const weekly = wins.findIndex((w) => w.label === CLAUDE_WEEKLY_LABEL);
    wins.splice(weekly >= 0 ? weekly + 1 : wins.length, 0, window);
  }
  return wins;
}

export const claudeAdapter: Adapter = {
  verified: true,
  async fetchManualResets(base, key, cred, signal) {
    return parseClaudeManualResets(await proxyCall(base, key, {
      authIndex: cred.auth_index as string, method: "GET",
      url: "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
      header: { ...BEARER, "Content-Type": "application/json", "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-cli/2.1.280 (external, cli)" },
    }, signal));
  },
  async fetch(base, key, cred, signal) {
    const authIndex = cred.auth_index as string;
    const body = await proxyCall(base, key, {
      authIndex,
      method: "GET",
      url: "https://api.anthropic.com/api/oauth/usage",
      header: { ...BEARER, "Content-Type": "application/json", "anthropic-beta": "oauth-2025-04-20" },
    }, signal);
    return parseClaudeUsage(body);
  },
};
