// CLIProxyAPI `/v1/*` client: request shape, key handling, error mapping. Fully offline (stubbed fetch).
import assert from "node:assert/strict";
import test from "node:test";
import { apiErrorDetail, apiUrl, cpaApiPost, redactSecrets } from "../../lib/cpa/api.ts";
import { CpaHttpError } from "../../lib/cpa/management.ts";

const BASE = "http://127.0.0.1:8317";
const KEY = "sk-test-client-key";

function stubFetch(response) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return typeof response === "function" ? response(url, init) : response.clone();
  };
  return { fetchImpl, calls };
}

function json(body, init = {}) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
}

test("apiUrl joins the base and a /v1 path", () => {
  assert.equal(apiUrl(BASE, "images/generations"), `${BASE}/v1/images/generations`);
  assert.equal(apiUrl(`${BASE}/cpa`, "/images/edits"), `${BASE}/cpa/v1/images/edits`);
});

test("cpaApiPost sends JSON with the bearer key and refuses redirects", async () => {
  const { fetchImpl, calls } = stubFetch(json({ ok: true }, { headers: { "x-cpa-trace-id": "1-2-3" } }));
  const result = await cpaApiPost(BASE, KEY, "images/generations", { prompt: "x" }, { fetchImpl, headers: { "x-extra": "1" } });
  assert.deepEqual(result.data, { ok: true });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("x-cpa-trace-id"), "1-2-3");
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, `${BASE}/v1/images/generations`);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(init.headers["content-type"], "application/json");
  assert.equal(init.headers["x-extra"], "1");
  assert.deepEqual(JSON.parse(init.body), { prompt: "x" });
  assert.ok(init.signal instanceof AbortSignal);
});

test("cpaApiPost omits authorization without a key", async () => {
  const { fetchImpl, calls } = stubFetch(json({}));
  await cpaApiPost(BASE, undefined, "images/generations", {}, { fetchImpl });
  assert.equal("authorization" in calls[0].init.headers, false);
});

test("cpaApiPost maps non-2xx to CpaHttpError with a sanitized detail and Retry-After", async () => {
  const body = { error: { message: `quota exceeded for key ${KEY}\n try later`, type: "rate_limit" } };
  const { fetchImpl } = stubFetch(json(body, { status: 429, headers: { "retry-after": "30" } }));
  const error = await cpaApiPost(BASE, KEY, "images/generations", {}, { fetchImpl }).catch((e) => e);
  assert.ok(error instanceof CpaHttpError);
  assert.equal(error.status, 429);
  assert.equal(error.scope, "api");
  assert.equal(error.message, "api HTTP 429");
  assert.equal(error.retryAfter, "30");
  assert.equal(error.detail, "quota exceeded for key *** try later");
  assert.ok(!JSON.stringify({ ...error, message: error.message }).includes(KEY));
});

test("cpaApiPost rejects an invalid JSON success body", async () => {
  const { fetchImpl } = stubFetch(new Response("not json", { status: 200 }));
  await assert.rejects(cpaApiPost(BASE, KEY, "x", {}, { fetchImpl }), /invalid JSON response/);
});

test("cpaApiPost propagates a redirect refusal from fetch", async () => {
  const fetchImpl = async (_url, init) => {
    assert.equal(init.redirect, "error");
    throw new TypeError("fetch failed: redirect mode is set to error");
  };
  await assert.rejects(cpaApiPost(BASE, KEY, "x", {}, { fetchImpl }), /redirect/);
});

test("cpaApiPost honors an already-aborted signal", async () => {
  const { fetchImpl, calls } = stubFetch(json({}));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(cpaApiPost(BASE, KEY, "x", {}, { fetchImpl, signal: controller.signal }), { name: "AbortError" });
  assert.equal(calls.length, 0);
});

test("apiErrorDetail reads common error shapes and truncates", () => {
  assert.equal(apiErrorDetail(JSON.stringify({ error: { message: "bad size" } })), "bad size");
  assert.equal(apiErrorDetail(JSON.stringify({ error: "plain" })), "plain");
  assert.equal(apiErrorDetail(JSON.stringify({ message: "top" })), "top");
  assert.equal(apiErrorDetail("  upstream   down "), "upstream down");
  assert.equal(apiErrorDetail(JSON.stringify({ error: { code: 1 } })), undefined, "structured bodies without a message");
  assert.equal(apiErrorDetail(""), undefined);
  const long = apiErrorDetail("x".repeat(1000));
  assert.equal(long.length, 400);
  assert.ok(long.endsWith("…"));
});

test("redactSecrets ignores empty and very short secrets", () => {
  assert.equal(redactSecrets("a-key-b", ["key", undefined, ""]), "a-key-b");
  assert.equal(redactSecrets("a-secret-b", ["secret"]), "a-***-b");
});
