import type { CpaHttpError } from "../../cpa/management.ts";
import type { Win } from "../types.ts";
import { BEARER, proxyCall, type Adapter } from "./adapter.ts";
import { firstIso, toNum } from "./parse.ts";

// ---- antigravity / gemini code assist (VERIFIED): POST retrieveUserQuotaSummary ----
// Mirror the CPA panel: body is {project} (NOT {metadata}), tried across hosts in
// order daily -> daily-sandbox -> prod. The same account reports DIFFERENT quota
// per host environment (e.g. 88% weekly on daily vs 57% on prod); Antigravity
// traffic is served by the daily host, so it is authoritative.
const ANTIGRAVITY_HOSTS = [
  "https://daily-cloudcode-pa.googleapis.com",
  "https://daily-cloudcode-pa.sandbox.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
];
// Must match the CPA panel's UA: upstream filters quota groups by client. The old
// `antigravity/cli/...` UA only returned "Claude and GPT models" (Gemini group missing).
export const ANTIGRAVITY_UA = "antigravity/hub/2.23.0 darwin/arm64";

export function parseQuotaSummary(body: string): Win[] {
  const data = JSON.parse(body) as {
    groups?: Array<{ displayName?: unknown; buckets?: Array<Record<string, unknown>> }>;
  };
  const wins: Win[] = [];
  for (const g of data.groups ?? []) {
    const gname = typeof g.displayName === "string" ? g.displayName : "Group";
    for (const b of g.buckets ?? []) {
      const frac = toNum(b.remainingFraction);
      if (frac === null) continue;
      const win = String(b.window ?? "").toLowerCase();
      const tag = win === "5h" ? "5h" : win === "weekly" ? "weekly" : win || "quota";
      wins.push({
        label: `${gname} · ${tag}`,
        remainingPct: Math.max(0, Math.min(100, frac * 100)),
        resetIso: firstIso(b.resetTime),
        group: gname,
      });
    }
  }
  return wins;
}

export const antigravityAdapter: Adapter = {
  verified: true,
  async fetch(base, key, cred, signal) {
    const authIndex = cred.auth_index as string;
    const header = { ...BEARER, "Content-Type": "application/json", "User-Agent": ANTIGRAVITY_UA };
    // project id comes from the auth-files listing; discover via loadCodeAssist if absent
    let project = cred.project_id;
    if (!project) {
      try {
        const body = await proxyCall(base, key, {
          authIndex, method: "POST",
          url: `${ANTIGRAVITY_HOSTS[0]}/v1internal:loadCodeAssist`,
          header, body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
        }, signal);
        const d = JSON.parse(body) as { cloudaicompanionProject?: unknown };
        const cp = d.cloudaicompanionProject;
        project = typeof cp === "string" ? cp : (cp as { id?: string } | undefined)?.id;
      } catch (err) {
        if (signal?.aborted || (err as CpaHttpError).status === 429) throw err;
        // fall through to the legacy metadata call below
      }
    }
    if (project) {
      let lastErr: unknown;
      for (const host of ANTIGRAVITY_HOSTS) {
        try {
          const body = await proxyCall(base, key, {
            authIndex, method: "POST",
            url: `${host}/v1internal:retrieveUserQuotaSummary`,
            header, body: JSON.stringify({ project }),
          }, signal);
          return parseQuotaSummary(body);
        } catch (err) {
          if (signal?.aborted || (err as CpaHttpError).status === 429) throw err;
          lastErr = err;
        }
      }
      throw lastErr;
    }
    // no project id (e.g. plain gemini-cli credential): legacy prod-host call
    const body = await proxyCall(base, key, {
      authIndex,
      method: "POST",
      url: "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      header,
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
    }, signal);
    return parseQuotaSummary(body);
  },
};
