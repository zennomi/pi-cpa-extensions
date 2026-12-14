// Generated-image artifacts: sniffing, dimensions, Codex path layout, safe non-destructive writes.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  defaultImageDir,
  imageArtifactPath,
  imageDimensions,
  imageOutputHint,
  sanitizePathSegment,
  saveImageArtifact,
  sniffImageMime,
} from "../../lib/image-gen/artifact.ts";
import { gifBytes, jpegBytes, pngBytes, webpBytes } from "./fixtures.mjs";

const root = mkdtempSync(join(tmpdir(), "pi-image-gen-artifact-"));
test.after(() => rmSync(root, { recursive: true, force: true }));

test("sniffImageMime recognizes PNG, JPEG, WebP and GIF only", () => {
  assert.equal(sniffImageMime(pngBytes()), "image/png");
  assert.equal(sniffImageMime(jpegBytes()), "image/jpeg");
  assert.equal(sniffImageMime(webpBytes()), "image/webp");
  assert.equal(sniffImageMime(gifBytes()), "image/gif");
  assert.equal(sniffImageMime(Buffer.from("<svg></svg>")), undefined);
  assert.equal(sniffImageMime(Buffer.from("RIFF0000WAVE")), undefined);
  assert.equal(sniffImageMime(new Uint8Array()), undefined);
});

test("imageDimensions reads headers of every supported type", () => {
  assert.deepEqual(imageDimensions(pngBytes(1536, 1024)), { width: 1536, height: 1024 });
  assert.deepEqual(imageDimensions(jpegBytes(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(imageDimensions(webpBytes(800, 600)), { width: 800, height: 600 });
  assert.deepEqual(imageDimensions(gifBytes(32, 16)), { width: 32, height: 16 });
  assert.equal(imageDimensions(Buffer.from("nope")), undefined);
  assert.equal(imageDimensions(pngBytes().subarray(0, 12)), undefined, "truncated header");
});

test("paths follow Codex sanitizing: <dir>/<session>/<call>.<ext>", () => {
  assert.equal(sanitizePathSegment("call_abc-123"), "call_abc-123");
  assert.equal(sanitizePathSegment("../evil/π id"), "___evil___id");
  assert.equal(sanitizePathSegment(""), "generated_image");
  assert.equal(imageArtifactPath("/r", "sess/1", "call:1", "image/png"), "/r/sess_1/call_1.png");
  assert.equal(imageArtifactPath("/r", "s", "c", "image/jpeg", 1), "/r/s/c-2.jpg");
});

test("saveImageArtifact writes 0600 files in 0700 dirs and never overwrites", async () => {
  const first = await saveImageArtifact(root, "session-1", "call-1", "image/png", pngBytes(1, 1));
  assert.equal(first, join(root, "session-1", "call-1.png"));
  assert.deepEqual(readFileSync(first), pngBytes(1, 1));
  if (process.platform !== "win32") {
    assert.equal(statSync(first).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(first)).mode & 0o777, 0o700);
  }
  const second = await saveImageArtifact(root, "session-1", "call-1", "image/png", pngBytes(2, 2));
  assert.equal(second, join(root, "session-1", "call-1-2.png"));
  assert.deepEqual(readFileSync(first), pngBytes(1, 1), "the original is untouched");
});

test("defaultImageDir: CLIPROXYAPI_IMAGE_DIR, else <agentDir>/generated_images", () => {
  assert.equal(defaultImageDir({ PI_AGENT_DIR: "/agent" }), "/agent/generated_images");
  assert.equal(defaultImageDir({}), join(homedir(), ".pi", "agent", "generated_images"));
  assert.equal(defaultImageDir({ CLIPROXYAPI_IMAGE_DIR: "~/pics" }), join(homedir(), "pics"));
  assert.equal(defaultImageDir({ CLIPROXYAPI_IMAGE_DIR: "  ", PI_AGENT_DIR: "/agent" }), "/agent/generated_images");
});

test("imageOutputHint uses Codex's wording and is capped at 1 KiB", () => {
  const hint = imageOutputHint("/a/b/c.png");
  assert.match(hint, /^Generated images are saved to \/a\/b as \/a\/b\/c\.png by default\./);
  assert.match(hint, /copy it and leave the original in place/);
  assert.match(hint, /already displayed to the user/);
  assert.equal(imageOutputHint(`/${"x".repeat(1000)}/c.png`), undefined);
});
