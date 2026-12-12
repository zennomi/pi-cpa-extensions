/**
 * Provider registries. OAuth adapters are keyed by normalized provider (`providerKey`); OpenAI-compatible
 * entries are keyed by their exact config name and never fall back to OAuth adapters (or vice versa).
 */

import { providerKey } from "../credentials.ts";
import type { AuthFile } from "../types.ts";
import type { Adapter } from "./adapter.ts";
import { antigravityAdapter } from "./antigravity.ts";
import { chRelayAdapter } from "./ch-relay.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import { kimiAdapter } from "./kimi.ts";
import { kiroAdapter } from "./kiro.ts";
import { xaiAdapter } from "./xai.ts";

export type { Adapter } from "./adapter.ts";
export { ANTIGRAVITY_UA, parseQuotaSummary } from "./antigravity.ts";
export { parseClaudeManualResets, parseClaudeUsage } from "./claude.ts";
export { codexWindowLabel, parseCodexManualResets, parseCodexUsage } from "./codex.ts";
export { kiroWindowLabel, parseKiroUsage } from "./kiro.ts";

export const ADAPTERS: Record<string, Adapter> = {
  claude: claudeAdapter,
  antigravity: antigravityAdapter,
  gemini: antigravityAdapter,
  kimi: kimiAdapter,
  codex: codexAdapter,
  xai: xaiAdapter,
  kiro: kiroAdapter,
};

export const COMPAT_ADAPTERS: Record<string, Adapter> = {
  "ch-relay": chRelayAdapter,
};

export function adapterFor(cred: AuthFile): Adapter | undefined {
  const registry = cred.type === "openai-compatibility" ? COMPAT_ADAPTERS : ADAPTERS;
  const name = providerKey(cred);
  return Object.hasOwn(registry, name) ? registry[name] : undefined;
}
