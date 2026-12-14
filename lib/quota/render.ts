/** Pure text rendering for the /quota panel and the footer meters. */

import type { SupportedAccount } from "./adapters/adapter.ts";
import { accountName, providerKey } from "./credentials.ts";
import { matchAccounts } from "./routing.ts";
import type { QuotaCredential, FooterColor, FooterTheme, ManualResets, ModelHint, QuotaSnapshot, Win } from "./types.ts";

export function formatReset(iso: string | null, now = Date.now()): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  let ms = t - now;
  if (ms <= 0) return "resets now";
  const days = Math.floor(ms / 86_400_000);
  ms -= days * 86_400_000;
  const hours = Math.floor(ms / 3_600_000);
  ms -= hours * 3_600_000;
  const minutes = Math.floor(ms / 60_000);
  if (days > 0) return `resets in ${days}d ${hours}h`;
  if (hours > 0) return `resets in ${hours}h ${minutes}m`;
  return `resets in ${minutes}m`;
}

function bar(pct: number, width = 12): string {
  const filled = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function formatAmount(val: number): string {
  if (Math.abs(val - Math.round(val)) < 0.000001) return String(Math.round(val));
  return String(Number(val.toFixed(2)));
}

/** Build display lines for one credential's normalized windows. */
export function renderWindows(wins: Win[], now = Date.now()): string[] {
  if (wins.length === 0) return ["  (no quota window data)"];
  return wins.map((w) => {
    const remain = w.remainingPct;
    const tagStr = w.tag ? ` · ${w.tag}` : "";
    if (remain === null) return `  ${w.label.padEnd(22)} n/a · ${formatReset(w.resetIso, now)}${tagStr}`;
    const used = Math.max(0, 100 - remain);
    // suppress when the displayed value rounds to 100%: upstream slides resetTime
    // on untouched buckets (always now+window), so a countdown there is an illusion.
    const resetStr = Math.round(remain) >= 100 ? "—" : formatReset(w.resetIso, now);
    const detailStr =
      w.used !== undefined && w.used !== null && w.limit !== undefined && w.limit !== null
        ? ` (${formatAmount(w.used)}/${formatAmount(w.limit)}${w.unit ? ` ${w.unit}` : ""} · ${formatAmount(Math.max(0, w.limit - w.used))} left)`
        : "";
    return `  ${w.label.padEnd(22)} ${bar(used)} ${used.toFixed(0)}% used · ${remain.toFixed(0)}% left${detailStr} · ${resetStr}${tagStr}`;
  });
}

/** Manual reset expiry is always GMT+7, independent of the machine's timezone. */
export function renderManualResets(resets: ManualResets, now = Date.now(), stale = false): string[] {
  const lines = [`  Manual resets: ${resets.availableCount ?? "n/a"}${stale ? " (cached, stale)" : ""}`];
  if (!resets.expiries.length) return lines;
  lines.push("  Manual reset expiry (GMT+7)");
  const sorted = [...resets.expiries].sort((a, b) => (a.expiresAt ? Date.parse(a.expiresAt) : Infinity) - (b.expiresAt ? Date.parse(b.expiresAt) : Infinity));
  for (const [index, expiry] of sorted.entries()) {
    let when = "Expiry unknown";
    if (expiry.expiresAt) {
      const t = Date.parse(expiry.expiresAt);
      if (Number.isFinite(t)) {
        const local = new Date(t + 7 * 3_600_000).toISOString();
        const days = Math.floor((t - now) / 86_400_000);
        const relative = t <= now ? "expired" : days >= 1 ? `in ${days} day${days === 1 ? "" : "s"}` : formatReset(expiry.expiresAt, now).replace("resets ", "");
        when = `${local.slice(5, 10).replace("-", "/")}, ${local.slice(11, 16)} · ${relative}`;
      }
    }
    lines.push(`    Reset ${index + 1}${expiry.count > 1 ? ` (${expiry.count} resets)` : ""}  ${when}`);
  }
  return lines;
}

/** Panel and notification lines for the collected accounts, in collection order. */
export function renderQuotaBlocks(snapshot: QuotaSnapshot, accounts: SupportedAccount[], now: number): string[] {
  const blocks: string[] = [];
  for (const { credential: cred, adapter } of accounts) {
    const index = cred.auth_index;
    const pk = providerKey(cred);
    const status = snapshot.statuses?.get(index);
    const wins = snapshot.windows.get(index);
    const heading = `● ${accountName(cred)} [${pk}]${adapter.verified ? "" : " (unverified)"}`;
    blocks.push(heading + (status?.stale ? " (cached, stale)" : ""));
    if (wins) blocks.push(...renderWindows(wins, now));
    const resets = snapshot.manualResets?.get(index);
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
  return blocks;
}

function shortTag(label: string): string {
  const l = label.toLowerCase();
  if (l.includes("5h") || l.includes("5-hour") || l.includes("five")) return "5h";
  if (l.includes("weekly") || l.includes("7-day") || l.includes("7d") || l.includes("week")) return "7d";
  return label.split(/[ ·(]/)[0];
}

/** Compact relative reset for the footer: " ↻1h44m", " ↻2d21h" ("" when unknown). */
export function compactReset(iso: string | null, now: number): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t) || t <= now) return "";
  const ms = t - now;
  const d = Math.floor(ms / 86_400_000);
  const h = Math.floor((ms % 86_400_000) / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  if (d > 0) return ` ↻${d}d${h}h`;
  if (h > 0) return ` ↻${h}h${m}m`;
  return ` ↻${m}m`;
}


function footerTone(remainingPct: number): FooterColor {
  if (remainingPct <= 10) return "error";
  if (remainingPct <= 30) return "warning";
  return "success";
}

function compactMeter(remainingPct: number, theme?: FooterTheme, width = 6): string {
  const filled = Math.round((remainingPct / 100) * width);
  const full = "━".repeat(filled);
  const empty = "─".repeat(width - filled);
  if (!theme) return full + empty;
  return (full ? theme.fg(footerTone(remainingPct), full) : "") + (empty ? theme.fg("dim", empty) : "");
}

function footerWindowRank(label: string): number {
  const tag = shortTag(label);
  if (tag === "5h") return 0;
  if (tag === "7d" || tag === "7h") return 1;
  return 2;
}

export function selectBestGroup(
  wins: Win[],
  model?: { provider?: string; id?: string } | string | null,
): string | undefined {
  const groups = [...new Set(wins.map((w) => w.group).filter((g): g is string => Boolean(g)))];
  if (groups.length <= 1) return groups[0];

  const modelStr = (typeof model === "string" ? model : `${model?.provider ?? ""} ${model?.id ?? ""}`).toLowerCase();
  if (modelStr) {
    if (modelStr.includes("claude") || modelStr.includes("gpt")) {
      const match = groups.find((g) => {
        const gl = g.toLowerCase();
        return gl.includes("claude") || gl.includes("gpt");
      });
      if (match) return match;
    }
    if (modelStr.includes("gemini") || modelStr.includes("antigravity")) {
      const match = groups.find((g) => g.toLowerCase().includes("gemini"));
      if (match) return match;
    }
  }

  // Prefer a group that has active usage (< 100% remaining), picking the most-used group
  let bestUsed: { group: string; minRemain: number } | undefined;
  for (const g of groups) {
    const groupWins = wins.filter((w) => w.group === g && w.remainingPct !== null);
    if (groupWins.length === 0) continue;
    const minRemain = Math.min(...groupWins.map((w) => w.remainingPct as number));
    if (minRemain < 100) {
      if (!bestUsed || minRemain < bestUsed.minRemain) {
        bestUsed = { group: g, minRemain };
      }
    }
  }
  if (bestUsed) return bestUsed.group;

  return groups[0];
}

/** Two general meters (5h/7d), followed by any windows scoped to the selected model. */
export function summaryFromWins(
  wins: Win[],
  now = Date.now(),
  theme?: FooterTheme,
  model?: { provider?: string; id?: string } | string | null,
): string {
  const chosenGroup = selectBestGroup(wins, model);
  const candidateWins = chosenGroup ? wins.filter((w) => w.group === chosenGroup) : wins;

  const sorted = candidateWins
    .map((w, index) => ({ w, index }))
    .filter(({ w }) => !w.model)
    .sort((a, b) => footerWindowRank(a.w.label) - footerWindowRank(b.w.label) || a.index - b.index);

  const footerWins: Array<{ w: Win; index: number }> = [];
  const seenTags = new Set<string>();
  for (const item of sorted) {
    const tag = shortTag(item.w.label);
    if (seenTags.has(tag)) continue;
    seenTags.add(tag);
    footerWins.push(item);
    if (footerWins.length >= 2) break;
  }

  if (footerWins.length < 2 && sorted.length > footerWins.length) {
    for (const item of sorted) {
      if (!footerWins.some((f) => f.index === item.index)) {
        footerWins.push(item);
        if (footerWins.length >= 2) break;
      }
    }
  }

  const modelId = (typeof model === "string" ? model : model?.id ?? "").toLowerCase();
  for (const [index, w] of candidateWins.entries()) {
    if (w.model && modelId.includes(w.model.toLowerCase())) footerWins.push({ w, index });
  }

  const parts: string[] = [];
  for (const { w } of footerWins) {
    if (w.remainingPct === null) continue;
    const remaining = Math.max(0, Math.min(100, w.remainingPct));
    const rounded = Math.round(remaining);
    const reset = rounded >= 100 ? "" : compactReset(w.resetIso, now);
    const tagStr = w.tag ? ` (${w.tag})` : "";
    const label = w.model ? w.model[0].toUpperCase() + w.model.slice(1) : shortTag(w.label);
    const value = `${rounded}%`;
    const styledLabel = theme ? theme.fg("dim", `${label} `) : `${label} `;
    const styledValue = theme ? theme.fg(footerTone(remaining), value) : value;
    const styledReset = theme && reset ? theme.fg("dim", reset) : reset;
    const styledTag = theme && tagStr ? theme.fg("dim", tagStr) : tagStr;
    parts.push(`${styledLabel}${compactMeter(remaining, theme)} ${styledValue}${styledReset}${styledTag}`);
  }
  return parts.length ? parts.join(theme ? theme.fg("dim", " · ") : " · ") : "n/a";
}

function accountLine(snapshot: QuotaSnapshot, cred: QuotaCredential, model: ModelHint, now: number, theme?: FooterTheme): string {
  const summary = summaryFromWins(snapshot.windows.get(cred.auth_index) ?? [], now, theme, model);
  const status = snapshot.statuses?.get(cred.auth_index);
  const note = status?.error ? ` · ${status.stale ? "stale; " : ""}${status.rateLimited ? "rate limited" : "refresh failed"}${status.retryAt ? compactReset(new Date(status.retryAt).toISOString(), now) : ""}` : "";
  return `${summary}${note}`;
}

export function quotaFooter(
  snapshot: QuotaSnapshot, model: ModelHint, selectedAuthIndex?: string | null,
  now = Date.now(), theme?: FooterTheme, orderHint?: string | null,
): string {
  const match = matchAccounts(model, snapshot.routes, selectedAuthIndex);
  if (match.kind === "unknown") return match.reason === "registry" ? "routing unavailable" : "auth unknown";

  if (match.accounts.length > 1) {
    const providers = new Set(match.accounts.map(providerKey));
    const ordered = match.accounts;
    const priority = selectedAuthIndex || orderHint;
    if (priority) {
      const index = ordered.findIndex((cred) => cred.auth_index === priority);
      if (index > 0) ordered.unshift(...ordered.splice(index, 1));
    }
    return ordered.map((credential) => {
      const marker = credential.auth_index === selectedAuthIndex ? "● " : "  ";
      const name = accountName(credential);
      const provider = providers.size > 1 ? ` [${providerKey(credential)}]` : "";
      return `${marker}${name}${provider} - ${accountLine(snapshot, credential, model, now, theme)}`;
    }).join("\n");
  }

  const cred = match.traced ?? match.accounts[0];
  const pk = providerKey(cred);
  const multiple = snapshot.routes.filter((r) => providerKey(r.credential) === pk && !r.credential.disabled).length > 1;
  const label = multiple ? `${accountName(cred)} [${pk}]` : pk;
  return `${label} ${accountLine(snapshot, cred, model, now, theme)}`;
}
