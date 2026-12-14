// image_gen backend against a stubbed CLIProxyAPI: endpoint, key scoping, decoding, saving, error mapping.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateImage } from "../../lib/image-gen/client.ts";
import { pngBytes } from "./fixtures.mjs";

const root = mkdtempSync(join(tmpdir(), "pi-image-gen-client-"));
const agent = join(root, "agent");
const out = join(root, "out");
const providerJson = join(agent, "cliproxyapi.json");
test.after(() => rmSync(root, { recursive: true, force: true }));
writeFileSync(join(root, "ref.png"), pngBytes(64, 64));

const KEY = "sk-local-client-key-123";
const IMAGE = pngBytes(1536, 1024, 64);
const REMOTE = "https://cpa.example.com";

function env(extra = {}) {
  return { PI_AGENT_DIR: agent, ...extra };
}

/** Writes `~/.pi/agent/cliproxyapi.json` for one test and removes it afterwards. */
function writeProviderConfig(t, provider) {
  mkdirSync(agent, { recursive: true });
  writeFileSync(providerJson, JSON.stringify(provider));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
}

function respond(body, init = {}) {
  const calls = [];
  const fetchImpl = async (url, requestInit) => {
    calls.push({ url: String(url), init: requestInit, body: JSON.parse(requestInit.body) });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
      ...init,
    });
  };
  return { fetchImpl, calls };
}

const okBody = {
  created: 1778832973,
  background: "opaque",
  data: [{ b64_json: IMAGE.toString("base64"), revised_prompt: "a red mug, studio light" }],
  output_format: "png",
  quality: "medium",
  size: "1536x1024",
  usage: { input_tokens: 10, output_tokens: 1372, total_tokens: 1382 },
};
const context = { sessionId: "sess-1", toolCallId: "call_1", cwd: root };

test("generates through /v1/images/generations with the Codex body and saves the image", async () => {
  const { fetchImpl, calls } = respond(okBody, { headers: { "x-cpa-trace-id": "1700000000-3-req", "content-type": "application/json" } });
  const result = await generateImage({ prompt: "A red mug on a table" }, context, {
    env: env({ CLIPROXYAPI_API_KEY: KEY }),
    fetchImpl,
    outputDir: out,
  });
  assert.equal(calls.length, 1, "no retries");
  assert.equal(calls[0].url, "http://127.0.0.1:8317/v1/images/generations");
  assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(calls[0].body, {
    prompt: "A red mug on a table",
    background: "opaque",
    model: "gpt-image-2",
    quality: "auto",
    size: "auto",
  });
  assert.equal(result.path, join(out, "sess-1", "call_1.png"));
  assert.deepEqual(readFileSync(result.path), IMAGE);
  assert.equal(result.base64, IMAGE.toString("base64"));
  assert.deepEqual(
    { ...result, base64: undefined, path: undefined },
    {
      base64: undefined,
      path: undefined,
      mimeType: "image/png",
      bytes: IMAGE.length,
      width: 1536,
      height: 1024,
      model: "gpt-image-2",
      operation: "generations",
      background: "opaque",
      size: "1536x1024",
      quality: "medium",
      revisedPrompt: "a red mug, studio light",
      inputImages: [],
      traceId: "1700000000-3-req",
    },
  );
});

test("edits post to /v1/images/edits and honor CLIPROXYAPI_IMAGE_MODEL and the base URL", async () => {
  const { fetchImpl, calls } = respond({ data: [{ b64_json: IMAGE.toString("base64") }] });
  const result = await generateImage(
    { prompt: "snowy background", referenced_image_paths: ["ref.png"], transparent_background: true },
    { ...context, toolCallId: "call_2" },
    { env: env({ CLIPROXYAPI_BASE_URL: "http://localhost:9999/v1", CLIPROXYAPI_IMAGE_MODEL: "gpt-image-2.6" }), fetchImpl, outputDir: out },
  );
  assert.equal(calls[0].url, "http://localhost:9999/v1/images/edits");
  assert.equal(calls[0].body.model, "gpt-image-2.6");
  assert.equal(calls[0].body.background, "transparent");
  assert.equal(calls[0].body.images.length, 1);
  assert.match(calls[0].body.images[0].image_url, /^data:image\/png;base64,/);
  assert.equal(result.operation, "edits");
  assert.equal(result.background, "transparent", "falls back to the requested background");
  assert.equal(result.size, "auto");
  assert.equal(result.inputImages[0].path, join(root, "ref.png"));
});

test("a cliproxyapi.json key goes to loopback proxies only", async (t) => {
  writeProviderConfig(t, { apiKey: KEY });

  const local = respond(okBody);
  await generateImage({ prompt: "x" }, { ...context, toolCallId: "local" }, { env: env(), fetchImpl: local.fetchImpl, outputDir: out });
  assert.equal(local.calls[0].init.headers.authorization, `Bearer ${KEY}`);

  const remote = respond(okBody);
  await generateImage({ prompt: "x" }, { ...context, toolCallId: "remote" }, {
    env: env({ CLIPROXYAPI_BASE_URL: REMOTE }),
    fetchImpl: remote.fetchImpl,
    outputDir: out,
  });
  assert.equal(remote.calls[0].url, `${REMOTE}/v1/images/generations`);
  assert.equal("authorization" in remote.calls[0].init.headers, false, "a bare JSON key never reaches a remote host");
});

test("HTTP errors become safe, actionable messages without the key", async () => {
  const cases = [
    [401, { error: { message: `invalid api key ${KEY}` } }, {}, /HTTP 401: invalid api key \*\*\*\. The CPA API key was rejected; check CLIPROXYAPI_API_KEY/],
    [403, { error: { message: "forbidden" } }, {}, /HTTP 403: forbidden\. .*cannot use gpt-image-2/],
    [404, "404 page not found", {}, /HTTP 404: 404 page not found\. .*disable-image-generation/],
    [429, { error: { message: "usage limit" } }, { "retry-after": "90" }, /HTTP 429: usage limit\. Image generation usage limit reached; retry after 90s\./],
    [400, { error: { message: "Invalid size" } }, {}, /^image generation failed: CLIProxyAPI returned HTTP 400: Invalid size$/],
  ];
  for (const [status, body, headers, pattern] of cases) {
    const { fetchImpl } = respond(body, { status, headers });
    const error = await generateImage({ prompt: "x" }, context, { env: env({ CLIPROXYAPI_API_KEY: KEY }), fetchImpl, outputDir: out }).catch(
      (e) => e,
    );
    assert.match(error.message, pattern, String(status));
    assert.ok(!error.message.includes(KEY), `key leaked for ${status}`);
  }
});

test("401 without any configured key explains where the key comes from", async () => {
  const { fetchImpl, calls } = respond({ error: { message: "Missing API key" } }, { status: 401 });
  const error = await generateImage({ prompt: "x" }, context, { env: env(), fetchImpl, outputDir: out }).catch((e) => e);
  assert.equal("authorization" in calls[0].init.headers, false);
  assert.match(error.message, /No CPA API key is configured for http:\/\/127\.0\.0\.1:8317; set CLIPROXYAPI_API_KEY/);
});

test("empty, non-image and invalid JSON responses fail clearly", async () => {
  for (const [body, pattern] of [
    [{ data: [] }, /returned no image data/],
    [{ data: [{ url: "https://example.com/x.png" }] }, /returned no image data/],
    [{ data: [{ b64_json: Buffer.from("not an image").toString("base64") }] }, /not a PNG, JPEG, WebP or GIF/],
    ["<html>", /invalid JSON response/],
  ]) {
    const { fetchImpl } = respond(body);
    await assert.rejects(generateImage({ prompt: "x" }, context, { env: env(), fetchImpl, outputDir: out }), pattern);
  }
});

test("network errors name the proxy; caller aborts propagate unchanged", async () => {
  const fetchImpl = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(
    generateImage({ prompt: "x" }, context, { env: env(), fetchImpl, outputDir: out }),
    /cannot reach CLIProxyAPI at http:\/\/127\.0\.0\.1:8317 \(fetch failed\)/,
  );

  const controller = new AbortController();
  const aborting = async () => {
    controller.abort();
    throw new DOMException("This operation was aborted", "AbortError");
  };
  await assert.rejects(
    generateImage({ prompt: "x" }, context, { env: env(), fetchImpl: aborting, outputDir: out, signal: controller.signal }),
    { name: "AbortError" },
  );
});

test("a request timeout is reported as such", async () => {
  const fetchImpl = (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  await assert.rejects(
    generateImage({ prompt: "x" }, context, { env: env(), fetchImpl, outputDir: out, timeoutMs: 20 }),
    /image generation timed out after 1s/,
  );
});

test("argument errors are raised before any request", async () => {
  const { fetchImpl, calls } = respond(okBody);
  await assert.rejects(
    generateImage({ prompt: "x", size: "999x999" }, context, { env: env(), fetchImpl, outputDir: out }),
    /multiples of 16/,
  );
  assert.equal(calls.length, 0);
});

test("a failed save still returns the image with saveError", async () => {
  const blocker = join(root, "blocker");
  writeFileSync(blocker, "file, not a directory");
  const { fetchImpl } = respond(okBody);
  const result = await generateImage({ prompt: "x" }, context, { env: env(), fetchImpl, outputDir: blocker });
  assert.equal(result.path, undefined);
  assert.match(result.saveError, /EEXIST|ENOTDIR|not a directory/);
  assert.equal(result.base64, IMAGE.toString("base64"));
});
