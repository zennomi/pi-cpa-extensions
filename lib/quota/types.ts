/** Shared quota data types (pure; no runtime imports). */

import type { AuthFile } from "../cpa/management.ts";

export type { AuthFile } from "../cpa/management.ts";

/** An auth file admitted to quota routing by discovery (or a validated cache entry). */
export type QuotaCredential = AuthFile & { auth_index: string };

// Normalized quota window (remaining-oriented; used = 100 - remaining).
export interface Win {
  label: string;
  remainingPct: number | null;
  resetIso: string | null;
  tag?: string;
  group?: string;
  /** Lowercase model scope for provider-specific windows (e.g. Claude Fable). */
  model?: string;
  used?: number | null;
  limit?: number | null;
  unit?: string;
}

export interface ManualResets {
  availableCount: number | null;
  expiries: Array<{ expiresAt: string | null; count: number }>;
}

export interface ProxyModel {
  provider?: string;
  id?: string;
  baseUrl?: string;
}

export type ModelHint = ProxyModel | string | null | undefined;

export interface CredentialModels {
  credential: QuotaCredential;
  // null means discovery failed; [] means the registry has no models for this auth.
  modelIds: string[] | null;
}

export interface QuotaStatus {
  checkedAt?: number;
  nextFetchAt?: number;
  error?: string;
  retryAt?: number;
  rateLimited?: boolean;
  manualResetsError?: string;
  pendingElsewhere?: boolean;
  stale: boolean;
}

export interface QuotaSnapshot {
  base: string;
  routes: CredentialModels[];
  routingPending?: boolean;
  windows: Map<string, Win[]>; // auth_index -> windows, never merged by provider
  manualResets?: Map<string, ManualResets>;
  statuses?: Map<string, QuotaStatus>;
}

export type AuthResolution =
  | { kind: "auth"; credential: QuotaCredential; source: "trace" | "registry" }
  | { kind: "ambiguous"; providers: string[]; count: number }
  | { kind: "unknown"; reason: "model" | "registry" | "auth" };

export type FooterColor = "dim" | "success" | "warning" | "error";

/** Minimal structural type so the pure formatter works without a runtime pi import. */
export interface FooterTheme {
  fg(color: FooterColor, text: string): string;
}
