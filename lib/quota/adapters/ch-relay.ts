// ---- OpenAI-compatible `ch-relay` gateway (VERIFIED): /_gateway/{usage,rate-limit-reset-credits} ----
// Called through management api-call from the proxy host, using the credential-free gateway origin
// discovered from `openai-compatibility` `base-url`. The gateway owns its Codex OAuth credential.

import type { QuotaCredential } from "../types.ts";
import { proxyCall, type Adapter } from "./adapter.ts";
import { parseCodexManualResets, parseCodexUsage } from "./codex.ts";

export const chRelayAdapter: Adapter = {
  verified: true,
  async fetch(base, key, cred, signal) {
    return parseCodexUsage(await chRelayCall(base, key, cred, "usage", signal));
  },
  async fetchManualResets(base, key, cred, signal) {
    return parseCodexManualResets(await chRelayCall(base, key, cred, "rate-limit-reset-credits", signal));
  },
};

export async function chRelayCall(base: string, key: string, cred: QuotaCredential, resource: string, signal?: AbortSignal): Promise<string> {
  if (!cred.base_url) throw new Error("ch-relay base-url unknown");
  return proxyCall(base, key, {
    authIndex: cred.auth_index, method: "GET",
    url: new URL(`/_gateway/${resource}`, cred.base_url).href,
    header: { Accept: "application/json" },
  }, signal);
}
