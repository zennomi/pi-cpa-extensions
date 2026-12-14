// The image_gen extension wired to a stub pi: tool result shape, history edits, renderers, skill discovery.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import imageGen from "../../extensions/image-gen/index.ts";
import { pngBytes } from "./fixtures.mjs";

const IMAGE = pngBytes(1024, 1536, 16);

function load() {
  const tools = [];
  const handlers = new Map();
  imageGen({
    registerTool: (tool) => tools.push(tool),
    on: (event, handler) => handlers.set(event, handler),
  });
  assert.equal(tools.length, 1);
  return { tool: tools[0], handlers };
}

function stubFetch(t, respond) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers });
    return respond(url, init);
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

function ok() {
  return new Response(JSON.stringify({ data: [{ b64_json: IMAGE.toString("base64") }], quality: "high", background: "opaque" }), {
    status: 200,
    headers: { "content-type": "application/json", "x-cpa-trace-id": "1-0-r" },
  });
}

function ctx(messages = []) {
  return {
    cwd: process.cwd(),
    sessionManager: {
      getSessionId: () => "session-ext",
      buildSessionProjection: () => ({ messages }),
      getBranch: () => [],
    },
  };
}

const theme = { fg: (_color, text) => text, bold: (text) => text };
const render = (component) => component.render(400).map((line) => line.trimEnd()).join("\n");

test("execute returns the hint, the image block, and byte-free details", async (t) => {
  const { tool } = load();
  const calls = stubFetch(t, ok);
  const updates = [];
  const result = await tool.execute("call-ext-1", { prompt: "A red mug" }, undefined, (update) => updates.push(update), ctx());

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8317/v1/images/generations");
  assert.deepEqual(calls[0].body, { prompt: "A red mug", background: "opaque", model: "gpt-image-2", quality: "auto", size: "auto" });
  assert.match(updates[0].content[0].text, /Generating image with gpt-image-2/);

  assert.equal(result.isError, undefined);
  const [text, image] = result.content;
  assert.equal(text.type, "text");
  const expectedPath = join(process.env.PI_AGENT_DIR, "generated_images", "session-ext", "call-ext-1.png");
  assert.match(text.text, new RegExp(`as ${expectedPath.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} by default`));
  assert.match(text.text, /Image: 1024x1536, PNG, .*model gpt-image-2, quality high, background opaque\./);
  assert.deepEqual(image, { type: "image", data: IMAGE.toString("base64"), mimeType: "image/png" });
  assert.deepEqual(readFileSync(expectedPath), IMAGE);

  assert.equal(result.details.ok, true);
  assert.equal(result.details.path, expectedPath);
  assert.equal(result.details.traceId, "1-0-r");
  assert.ok(!JSON.stringify(result.details).includes(IMAGE.toString("base64")), "details carry no image bytes");
  assert.deepEqual(result.structuredContent, result.details);
});

test("num_last_images_to_include reads the session projection", async (t) => {
  const { tool } = load();
  const calls = stubFetch(t, ok);
  const attached = pngBytes(8, 8);
  const messages = [{ role: "user", content: [{ type: "text", text: "fix this" }, { type: "image", data: attached.toString("base64"), mimeType: "image/png" }] }];
  const result = await tool.execute("call-ext-2", { prompt: "remove the logo", num_last_images_to_include: 1 }, undefined, undefined, ctx(messages));
  assert.equal(calls[0].url, "http://127.0.0.1:8317/v1/images/edits");
  assert.deepEqual(calls[0].body.images, [{ image_url: `data:image/png;base64,${attached.toString("base64")}` }]);
  assert.equal(result.details.inputImages[0].source, "conversation");
});

test("failures return isError with the safe message and no retries", async (t) => {
  const { tool } = load();
  const calls = stubFetch(t, () => new Response(JSON.stringify({ error: { message: "usage limit" } }), { status: 429 }));
  const result = await tool.execute("call-ext-3", { prompt: "x" }, undefined, undefined, ctx());
  assert.equal(calls.length, 1);
  assert.equal(result.isError, true);
  const message = "image generation failed: CLIProxyAPI returned HTTP 429: usage limit. Image generation usage limit reached.";
  assert.equal(result.content[0].text, `${message}\nNo fallback image generation was attempted.`);
  assert.deepEqual(result.details, { ok: false, error: message });
  assert.equal(result.content.some((item) => item.type === "image"), false);
});

test("a caller abort propagates instead of becoming a tool result", async (t) => {
  const { tool } = load();
  const controller = new AbortController();
  stubFetch(t, () => {
    controller.abort();
    throw new DOMException("aborted", "AbortError");
  });
  await assert.rejects(tool.execute("call-ext-4", { prompt: "x" }, controller.signal, undefined, ctx()), { name: "AbortError" });
});

test("renderers summarize the call and the result", (t) => {
  const { tool } = load();
  const state = {};
  const base = { state, executionStarted: true, expanded: false, isError: false, durationMs: 12_000, invalidate() {} };
  const call = render(
    tool.renderCall(
      { prompt: "A   red\nmug", referenced_image_paths: ["a.png", "b.png"], transparent_background: true, size: "1536x1024", quality: "low" },
      theme,
      base,
    ),
  );
  assert.equal(call, "image_gen edit ×2 · transparent · 1536x1024 · quality low\nA red mug");

  const success = render(
    tool.renderResult(
      { content: [], details: { ok: true, path: "/x/y.png", width: 1024, height: 1536, bytes: 2048, mimeType: "image/png" } },
      { expanded: false, isPartial: false },
      theme,
      base,
    ),
  );
  assert.equal(success, "✓ /x/y.png · 1024x1536 · 2.0 KB · PNG · took 12s");

  const failure = render(
    tool.renderResult(
      { content: [{ type: "text", text: "boom" }], details: { ok: false, error: "boom" } },
      { expanded: false, isPartial: false },
      theme,
      { ...base, isError: true },
    ),
  );
  assert.equal(failure, "✗ boom · took 12s");

  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const partialContext = { ...base, state: {}, invalidate: t.mock.fn() };
  const partial = render(
    tool.renderResult(
      { content: [{ type: "text", text: "Generating image with gpt-image-2 via CLIProxyAPI…" }], details: { ok: true } },
      { expanded: false, isPartial: true },
      theme,
      partialContext,
    ),
  );
  assert.match(partial, /^Generating image with gpt-image-2 via CLIProxyAPI… 0s$/);
  t.mock.timers.tick(1000);
  assert.ok(partialContext.invalidate.mock.callCount() > 0, "a running call requests a redraw");
  tool.renderResult({ content: [], details: { ok: true, path: "/x" } }, { expanded: false, isPartial: false }, theme, partialContext);
  const finalRedraws = partialContext.invalidate.mock.callCount();
  t.mock.timers.tick(3000);
  assert.equal(partialContext.invalidate.mock.callCount(), finalRedraws, "a completed call no longer requests redraws");
});

test("resources_discover contributes the bundled image-gen skill", async () => {
  const { handlers } = load();
  const result = await handlers.get("resources_discover")({ type: "resources_discover", cwd: process.cwd(), reason: "startup" });
  assert.equal(result.skillPaths.length, 1);
  assert.ok(existsSync(join(result.skillPaths[0], "SKILL.md")));
});
