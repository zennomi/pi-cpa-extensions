/**
 * Minimal client for the CLIProxyAPI OpenAI-compatible API (`/v1/*`), authenticated with a CPA client API key
 * (see `resolveApiKey`). The proxy picks the upstream credential itself, so callers never handle OAuth tokens.
 *
 * - `fetchImpl` defaults to `globalThis.fetch`, looked up per request (tests stub it).
 * - Non-2xx responses throw `CpaHttpError` with scope "api" and a sanitized `detail`; network errors propagate.
 * - Redirects are refused so the key is never replayed to another location.
 */
import { CpaHttpError, requestSignal, retryAfterHeader, type CpaFetch } from "./management.ts";
import { isRecord, nonEmptyString } from "./util.ts";

export const API_TIMEOUT_MS = 120_000;
const MAX_ERROR_DETAIL_CHARS = 400;

export interface ApiOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: CpaFetch;
  /** Extra request headers (never `authorization`, which is derived from the key). */
  headers?: Record<string, string>;
}

export interface ApiResponse<T> {
  data: T;
  status: number;
  headers: Headers;
}

export function apiUrl(base: string, path: string): string {
  return `${base}/v1/${path.replace(/^\/+/, "")}`;
}

/** Replaces every occurrence of the given secrets with `***`. */
export function redactSecrets(text: string, secrets: ReadonlyArray<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("***");
  }
  return out;
}

/**
 * Extracts a short, single-line message from an error body (`{error:{message}}`, `{error:"…"}`, `{message}`
 * or plain text). Secrets are redacted and the result is truncated; empty bodies yield undefined.
 */
export function apiErrorDetail(body: string, secrets: ReadonlyArray<string | undefined> = []): string | undefined {
  let message: string | undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed)) {
      const error = parsed.error;
      if (isRecord(error) && nonEmptyString(error.message)) message = error.message;
      else if (nonEmptyString(error)) message = error;
      else if (nonEmptyString(parsed.message)) message = parsed.message;
    }
  } catch {
    // not JSON: use the raw text below
  }
  if (message === undefined && !/^\s*[[{]/.test(body)) message = body;
  if (!message) return undefined;
  const clean = redactSecrets(message, secrets).replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  return clean.length > MAX_ERROR_DETAIL_CHARS ? `${clean.slice(0, MAX_ERROR_DETAIL_CHARS - 1)}…` : clean;
}

/** POSTs JSON to `{base}/v1/<path>` and returns the parsed 2xx JSON body; throws `CpaHttpError` otherwise. */
export async function cpaApiPost<T>(
  base: string,
  key: string | undefined,
  path: string,
  body: unknown,
  options: ApiOptions = {},
): Promise<ApiResponse<T>> {
  const fetchImpl: CpaFetch = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const headers: Record<string, string> = {
    ...options.headers,
    accept: "application/json",
    "content-type": "application/json",
  };
  if (key) headers.authorization = `Bearer ${key}`;
  const response = await fetchImpl(apiUrl(base, path), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    redirect: "error",
    signal: requestSignal(options.signal, options.timeoutMs ?? API_TIMEOUT_MS),
  });
  options.signal?.throwIfAborted();
  if (!response.ok) {
    const retryAfter = retryAfterHeader(response.headers);
    const text = await response.text().catch(() => "");
    options.signal?.throwIfAborted();
    throw new CpaHttpError(response.status, "api", retryAfter, apiErrorDetail(text, [key]));
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    options.signal?.throwIfAborted();
    throw new Error("invalid JSON response");
  }
  options.signal?.throwIfAborted();
  return { data: data as T, status: response.status, headers: response.headers };
}
