/**
 * Minimal CLIProxyAPI Management API client (`/v0/management/*`), shared by every CPA extension.
 *
 * - `fetchImpl` defaults to `globalThis.fetch`, looked up per request (tests stub it).
 * - Non-2xx responses throw `CpaHttpError` with scope "management"; network errors propagate unchanged.
 * - Redirects are refused so the bearer key is never replayed to another location.
 */
import { isRecord } from "./util.ts";

export type CpaFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
export type HttpErrorScope = "upstream" | "management" | "api";
export type ResponseHeaders = Record<string, string | string[]>;

export const MANAGEMENT_TIMEOUT_MS = 20_000;

export interface ManagementOptions {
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

export function managementUrl(base: string, path: string): string {
  return `${base}/v0/management/${path}`;
}

/** Combines the caller's signal with a timeout; throws right away when the caller already aborted. */
export function requestSignal(signal: AbortSignal | undefined, timeout: number): AbortSignal {
  signal?.throwIfAborted();
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
}

/** Sends one management request and returns the 2xx response; throws `CpaHttpError` otherwise. */
export async function managementRequest(
  base: string,
  key: string,
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
  options: ManagementOptions = {},
): Promise<Response> {
  const fetchImpl: CpaFetch = options.fetchImpl ?? ((input, requestInit) => globalThis.fetch(input, requestInit));
  const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${key}` };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetchImpl(managementUrl(base, path), {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    redirect: "error",
    signal: requestSignal(options.signal, options.timeoutMs ?? MANAGEMENT_TIMEOUT_MS),
  });
  options.signal?.throwIfAborted();
  if (!response.ok) {
    const retryAfter = retryAfterHeader(response.headers);
    await response.body?.cancel().catch(() => {});
    throw new CpaHttpError(response.status, "management", retryAfter);
  }
  return response;
}

async function jsonBody<T>(response: Response, signal: AbortSignal | undefined): Promise<T> {
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    signal?.throwIfAborted();
    throw new Error("invalid JSON response");
  }
  signal?.throwIfAborted();
  return data as T;
}

export async function managementGet<T>(base: string, key: string, path: string, options: ManagementOptions = {}): Promise<T> {
  const response = await managementRequest(base, key, path, { method: "GET" }, options);
  return jsonBody<T>(response, options.signal);
}

export async function managementPost<T>(
  base: string,
  key: string,
  path: string,
  body: unknown,
  options: ManagementOptions = {},
): Promise<T> {
  const response = await managementRequest(base, key, path, { method: "POST", body }, options);
  return jsonBody<T>(response, options.signal);
}

export interface ApiCallRequest {
  authIndex: string;
  method: string;
  url: string;
  header?: Record<string, string>;
  /** Must be a string; the proxy rejects object bodies. */
  body?: string;
}

export interface ApiCallResponse {
  status_code: number;
  body: string;
  header?: ResponseHeaders;
}

/**
 * Proxies one upstream request through `POST /v0/management/api-call`, using the stored OAuth credential
 * of `authIndex`. The proxy substitutes `$TOKEN$` in headers with that credential's bearer token.
 */
export function managementApiCall(
  base: string,
  key: string,
  request: ApiCallRequest,
  options: ManagementOptions = {},
): Promise<ApiCallResponse> {
  return managementPost<ApiCallResponse>(base, key, "api-call", request, options);
}

/** One entry of `GET /v0/management/auth-files` (only the fields these extensions use). */
export interface AuthFile {
  id: string;
  name: string;
  provider?: string;
  type?: string;
  auth_index?: string;
  disabled?: boolean;
  unavailable?: boolean;
  email?: string;
  label?: string;
  project_id?: string;
  account_id?: string;
  base_url?: string;
}

/** Lists every auth file the proxy holds (all providers, including disabled ones). */
export async function listAuthFiles(base: string, key: string, options: ManagementOptions = {}): Promise<AuthFile[]> {
  const data = await managementGet<unknown>(base, key, "auth-files", options);
  let files: unknown;
  if (Array.isArray(data)) files = data;
  else if (isRecord(data) && (data.files === undefined || Array.isArray(data.files))) files = data.files ?? [];
  if (!Array.isArray(files)) throw new Error("unexpected auth-files response");
  return files.filter(isRecord) as unknown as AuthFile[];
}

/** Raw content of one auth file (contains OAuth secrets: never persist or log it). */
export async function downloadAuthFile(base: string, key: string, name: string, options: ManagementOptions = {}): Promise<string> {
  const response = await managementRequest(base, key, authFileDownloadPath(name), { method: "GET" }, options);
  const text = await response.text();
  options.signal?.throwIfAborted();
  return text;
}

export function authFileDownloadPath(name: string): string {
  return `auth-files/download?name=${encodeURIComponent(name)}`;
}
