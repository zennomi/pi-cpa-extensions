/** Model → credential routing from the live registry and `X-CPA-TRACE-ID`; never guesses by model family. */

import { isLoopbackUrl } from "../cpa/config.ts";
import { providerKey } from "./credentials.ts";
import type { QuotaCredential, AuthResolution, CredentialModels, ModelHint, ProxyModel } from "./types.ts";

/** Only attribute a pi model to this proxy when its actual endpoint matches. */
export function isProxyModel(model: ProxyModel | null | undefined, base: string): boolean {
  if (!model?.baseUrl) return false;
  try {
    const endpoint = new URL(model.baseUrl);
    const proxy = new URL(base);
    const host = (url: URL) => isLoopbackUrl(url) ? "loopback" : url.hostname;
    const path = proxy.pathname.replace(/\/$/, "");
    return endpoint.protocol === proxy.protocol && host(endpoint) === host(proxy) &&
      endpoint.port === proxy.port &&
      (endpoint.pathname === path || endpoint.pathname.startsWith(`${path}/`));
  } catch {
    return false;
  }
}

/** Trace format: timestamp-auth_index-request_id. Request IDs may contain hyphens. */
export function authIndexFromHeaders(headers: Record<string, string>): string | null {
  const trace = Object.entries(headers).find(([name]) => name.toLowerCase() === "x-cpa-trace-id")?.[1]?.trim();
  // CLIProxyAPI generates 16-hex stable auth indexes; do not parse request IDs with split("-").
  return trace?.match(/^\d{14}-([a-f\d]{16})-\S+$/i)?.[1] ?? null;
}

type UnknownAuth = Extract<AuthResolution, { kind: "unknown" }>;

function modelCandidates(model: ModelHint, enabled: CredentialModels[]): QuotaCredential[] | UnknownAuth {
  const id = (typeof model === "string" ? model : model?.id)?.trim();
  if (!id) return { kind: "unknown", reason: "model" };
  // Never treat a missing/failed registry response as proof that only one auth supports the model.
  if (enabled.some((route) => route.modelIds === null)) return { kind: "unknown", reason: "registry" };
  const matching = (name: string) => enabled.filter((route) => route.modelIds?.includes(name));
  let candidates = matching(id);
  if (!candidates.length) candidates = matching(id.toLowerCase());
  // Match full registered IDs first, then CLIProxyAPI's optional thinking suffix. Preserve prefixes.
  if (!candidates.length) {
    const plain = id.replace(/\([^()]*\)$/, "").trim();
    if (plain !== id) candidates = matching(plain);
  }
  return candidates.length ? candidates.map((r) => r.credential) : { kind: "unknown", reason: "model" };
}

export function matchAccounts(model: ModelHint, routes: CredentialModels[], selectedAuthIndex?: string | null):
  UnknownAuth | { kind: "matched"; accounts: QuotaCredential[]; traced?: QuotaCredential } {
  const enabled = routes.filter(({ credential }) => !credential.disabled);
  const traced = selectedAuthIndex ? enabled.find((r) => r.credential.auth_index === selectedAuthIndex)?.credential : undefined;
  if (selectedAuthIndex && !traced) return { kind: "unknown", reason: "auth" };
  const candidates = modelCandidates(model, enabled);
  // A valid trace is authoritative even when discovery failed or advertised a different account.
  if (traced && (!Array.isArray(candidates) || !candidates.some((c) => c.auth_index === selectedAuthIndex))) {
    return { kind: "matched", accounts: [traced], traced };
  }
  return Array.isArray(candidates) ? { kind: "matched", accounts: candidates, traced } : candidates;
}

/** Resolve candidates from the runtime registry, or the exact last selected auth from a trace. */
export function resolveModelAuth(model: ModelHint, routes: CredentialModels[], selectedAuthIndex?: string | null): AuthResolution {
  const match = matchAccounts(model, routes, selectedAuthIndex);
  if (match.kind === "unknown") return match;
  if (match.traced) return { kind: "auth", credential: match.traced, source: "trace" };
  if (match.accounts.length === 1) return { kind: "auth", credential: match.accounts[0], source: "registry" };
  return { kind: "ambiguous", providers: [...new Set(match.accounts.map(providerKey))], count: match.accounts.length };
}
