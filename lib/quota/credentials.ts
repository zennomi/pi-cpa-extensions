/** Credential discovery: enabled auth files, OpenAI-compatible entries, and their advertised model IDs. */

import { listAuthFiles, managementGet, type AuthFile, type CpaHttpError } from "../cpa/management.ts";
import { asRecord, firstString } from "../cpa/util.ts";
import type { CredentialModels, QuotaCredential } from "./types.ts";

// List every OAuth credential the proxy holds (any provider), enabled only.
export async function listCredentials(base: string, key: string, signal?: AbortSignal): Promise<QuotaCredential[]> {
  const files = await listAuthFiles(base, key, { signal });
  const seen = new Set<string>();
  return files.filter((f): f is QuotaCredential => {
    if (typeof f.auth_index !== "string" || !f.auth_index || f.disabled || seen.has(f.auth_index)) return false;
    seen.add(f.auth_index);
    return true;
  });
}

/** Compat credentials are config-backed, not auth-files; their advertised aliases are the registry. */
export async function listOpenAICompat(base: string, key: string, signal?: AbortSignal): Promise<CredentialModels[]> {
  let data: Record<string, unknown>;
  try {
    data = await managementGet<Record<string, unknown>>(base, key, "openai-compatibility", { signal });
  } catch (err) {
    if (!signal?.aborted && (err as CpaHttpError).status === 404) return [];
    throw err;
  }
  const entries = data["openai-compatibility"];
  if (!Array.isArray(entries)) throw new Error("invalid OpenAI compatibility registry response");
  const routes: CredentialModels[] = [];
  for (const value of entries) {
    const entry = asRecord(value);
    const name = typeof entry?.name === "string" ? entry.name.trim() : "";
    const index = entry?.["auth-index"];
    if (!name || entry?.disabled || typeof index !== "string" || !/^[a-f\d]{16}$/i.test(index)) continue;
    let baseUrl: string | undefined;
    try {
      const url = new URL(String(entry?.["base-url"] ?? ""));
      // Never retain URL credentials/query secrets in shared routing metadata.
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) baseUrl = url.origin;
    } catch { /* Unknown base URL stays explicit; never guess an endpoint. */ }
    const models = entry?.models;
    const modelIds = Array.isArray(models) ? models.flatMap((value) => {
      const model = asRecord(value);
      const id = firstString(model?.alias, model?.name);
      return id ? [id] : [];
    }) : null;
    routes.push({ credential: {
      id: `openai-compatibility:${name}`, name, provider: name.toLowerCase(), type: "openai-compatibility",
      label: name, auth_index: index, ...(baseUrl ? { base_url: baseUrl } : {}),
    }, modelIds });
  }
  return routes;
}

// Normalize provider name the same way the GUI does.
export function providerKey(f: AuthFile): string {
  if (f.type === "openai-compatibility") return f.name.trim().toLowerCase();
  const raw = (f.provider ?? f.type ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (raw === "x-ai" || raw === "grok") return "xai";
  if (raw === "kiro-ha") return "kiro";
  return raw;
}

export function accountName(cred: AuthFile): string {
  return cred.email || cred.label || cred.name;
}

export async function discoverCredentialModels(base: string, key: string, creds: QuotaCredential[], signal?: AbortSignal): Promise<CredentialModels[]> {
  return Promise.all(creds.map(async (credential) => {
    try {
      const name = encodeURIComponent(credential.name || credential.id);
      const data = await managementGet<{ models?: Array<{ id?: string }> }>(base, key, `auth-files/models?name=${name}`, { signal });
      if (!Array.isArray(data.models)) throw new Error("invalid model registry response");
      return { credential, modelIds: data.models.flatMap((m) => typeof m.id === "string" ? [m.id] : []) };
    } catch (err) {
      if (signal?.aborted || (err as CpaHttpError).status === 429) throw err;
      return { credential, modelIds: null };
    }
  }));
}
