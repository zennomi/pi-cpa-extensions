/** HTTP primitives shared by the management and OpenAI-compatible CPA endpoints. */
export type CpaFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
export type HttpErrorScope = "upstream" | "management" | "api";
export type ResponseHeaders = Record<string, string | string[]>;

export interface CpaRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: CpaFetch;
}

/** Stable message format; persisted caches and callers match on it. */
export function httpErrorMessage(scope: HttpErrorScope, status: number): string {
  return `${scope} HTTP ${status}`;
}

export class CpaHttpError extends Error {
  readonly status: number;
  readonly scope: HttpErrorScope;
  readonly retryAfter?: string;
  /** Sanitized server error message (never part of `message`, which persisted caches match on). */
  readonly detail?: string;

  constructor(status: number, scope: HttpErrorScope, retryAfter?: string, detail?: string) {
    super(httpErrorMessage(scope, status));
    this.status = status;
    this.scope = scope;
    this.retryAfter = retryAfter;
    if (detail) this.detail = detail;
  }
}

export function retryAfterHeader(headers: Headers | ResponseHeaders | undefined): string | undefined {
  if (headers instanceof Headers) return headers.get("retry-after") ?? undefined;
  const value = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === "retry-after")?.[1];
  return Array.isArray(value) ? value[0] : value;
}

/** Parses numeric-seconds or HTTP-date `Retry-After` into milliseconds from `now`. */
export function retryAfterMs(value: string | undefined, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const ms = Number(text) * 1000;
    return Number.isFinite(ms) ? Math.min(ms, Math.max(0, 8.64e15 - now)) : undefined;
  }
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

/** Combines the caller's signal with a timeout; throws right away when the caller already aborted. */
export function requestSignal(signal: AbortSignal | undefined, timeout: number): AbortSignal {
  signal?.throwIfAborted();
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
}

export const INVALID_JSON_RESPONSE = "invalid JSON response";

export async function jsonBody<T>(response: Response, signal: AbortSignal | undefined): Promise<T> {
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    signal?.throwIfAborted();
    throw new Error(INVALID_JSON_RESPONSE);
  }
  signal?.throwIfAborted();
  return data as T;
}
