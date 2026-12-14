// image_gen request building: Codex-parity bodies, argument validation, path and conversation images.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_IMAGE_MODEL,
  imageSelection,
  normalizeQuality,
  normalizeSize,
  prepareImageRequest,
  recentConversationImages,
  resolveImageModel,
  resolveInputPath,
} from "../../lib/image-gen/request.ts";
import { gifBytes, jpegBytes, pngBytes, webpBytes } from "./fixtures.mjs";

const dir = mkdtempSync(join(tmpdir(), "pi-image-gen-request-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const png = pngBytes(64, 64);
const jpeg = jpegBytes(640, 480);
writeFileSync(join(dir, "a.png"), png);
writeFileSync(join(dir, "b.jpg"), jpeg);
writeFileSync(join(dir, "notes.txt"), "not an image");
mkdirSync(join(dir, "folder"));

const options = { model: DEFAULT_IMAGE_MODEL, cwd: dir };

test("a new image posts exactly Codex's generation body", async () => {
  const prepared = await prepareImageRequest({ prompt: "A cinematic photo of a red sports car" }, options);
  assert.equal(prepared.operation, "generations");
  assert.deepEqual(prepared.inputImages, []);
  // Same JSON as codex-rs app-server imagegen_extension integration test (rust-v0.177.3).
  assert.deepEqual(prepared.body, {
    prompt: "A cinematic photo of a red sports car",
    background: "opaque",
    model: "gpt-image-2",
    quality: "auto",
    size: "auto",
  });
  for (const key of ["n", "stream", "output_format", "images"]) assert.equal(key in prepared.body, false, key);
});

test("transparent background, size and quality map onto the body", async () => {
  const prepared = await prepareImageRequest(
    { prompt: " cutout ", transparent_background: true, size: "1536X1024", quality: "LOW" },
    options,
  );
  assert.deepEqual(prepared.body, {
    prompt: "cutout",
    background: "transparent",
    model: "gpt-image-2",
    quality: "low",
    size: "1536x1024",
  });
});

test("referenced_image_paths become ordered data URLs on the edit endpoint", async () => {
  const prepared = await prepareImageRequest(
    { prompt: "Change the background to a snowy mountain", referenced_image_paths: ["@a.png", join(dir, "b.jpg")] },
    { ...options, model: "gpt-image-2.5" },
  );
  assert.equal(prepared.operation, "edits");
  assert.deepEqual(prepared.body, {
    images: [
      { image_url: `data:image/png;base64,${png.toString("base64")}` },
      { image_url: `data:image/jpeg;base64,${jpeg.toString("base64")}` },
    ],
    prompt: "Change the background to a snowy mountain",
    background: "opaque",
    model: "gpt-image-2.5",
    quality: "auto",
    size: "auto",
  });
  assert.deepEqual(
    prepared.inputImages.map(({ source, path, mimeType, bytes }) => ({ source, path, mimeType, bytes })),
    [
      { source: "path", path: join(dir, "a.png"), mimeType: "image/png", bytes: png.length },
      { source: "path", path: join(dir, "b.jpg"), mimeType: "image/jpeg", bytes: jpeg.length },
    ],
  );
  assert.match(prepared.inputImages[0].sha256, /^[0-9a-f]{64}$/);
});

test("unreadable, non-file and non-image paths fail with Codex-style messages", async () => {
  await assert.rejects(
    prepareImageRequest({ prompt: "x", referenced_image_paths: ["missing.png"] }, options),
    /^Error: unable to read referenced image at `.*missing\.png`/,
  );
  await assert.rejects(
    prepareImageRequest({ prompt: "x", referenced_image_paths: ["folder"] }, options),
    /unable to read referenced image .*not a regular file/,
  );
  await assert.rejects(
    prepareImageRequest({ prompt: "x", referenced_image_paths: ["notes.txt"] }, options),
    /unable to process referenced image at `.*notes\.txt`: unsupported image type/,
  );
});

test("argument validation mirrors Codex", async () => {
  await assert.rejects(prepareImageRequest({ prompt: "   " }, options), /`prompt` must not be empty/);
  await assert.rejects(
    prepareImageRequest({ prompt: "x", referenced_image_paths: ["a.png"], num_last_images_to_include: 1 }, options),
    /provide only one of `referenced_image_paths` or `num_last_images_to_include`/,
  );
  await assert.rejects(
    prepareImageRequest({ prompt: "x", referenced_image_paths: Array(6).fill("a.png") }, options),
    /`referenced_image_paths` must contain at most 5 paths/,
  );
  for (const count of [0, 6, 1.5]) {
    assert.throws(() => imageSelection({ prompt: "x", num_last_images_to_include: count }), /must be between 1 and 5/);
  }
  assert.deepEqual(imageSelection({ prompt: "x", referenced_image_paths: [], num_last_images_to_include: 2 }), {
    paths: [],
    count: 2,
  }, "an empty path list counts as absent, as in Codex");
  assert.throws(() => imageSelection({ prompt: "x", referenced_image_paths: [""] }), /non-empty paths/);
});

test("size validation enforces gpt-image-2 constraints and passes other models through", () => {
  for (const ok of ["auto", "", undefined, "1024x1024", "1536x1024", "1024x1536", "2048x1152", "3840x2160", "2160x3840", "2048 x 2048"]) {
    assert.doesNotThrow(() => normalizeSize(ok, "gpt-image-2"), String(ok));
  }
  assert.equal(normalizeSize(" AUTO ", "gpt-image-2"), "auto");
  assert.equal(normalizeSize("2048 × 1152", "gpt-image-2"), "2048x1152");
  assert.throws(() => normalizeSize("1000x1000", "gpt-image-2"), /multiples of 16/);
  assert.throws(() => normalizeSize("3072x1008", "gpt-image-2"), /ratio must be at most 3:1/);
  assert.throws(() => normalizeSize("4096x2304", "gpt-image-2"), /longest edge must be at most 3840px/);
  assert.throws(() => normalizeSize("512x512", "gpt-image-2"), /total pixels must be between 655,360 and 8,294,400/);
  assert.throws(() => normalizeSize("512x512", "codex/gpt-image-2.6-flare"), /total pixels/);
  assert.throws(() => normalizeSize("big", "gpt-image-2"), /must be "auto" or WIDTHxHEIGHT/);
  assert.throws(() => normalizeSize("0x1024", "gpt-image-1.5"), /positive edges/);
  assert.equal(normalizeSize("512x512", "gpt-image-1.5"), "512x512", "only gpt-image-2* limits are known");
});

test("quality accepts auto/low/medium/high only", () => {
  assert.equal(normalizeQuality(undefined), "auto");
  assert.equal(normalizeQuality(" High "), "high");
  assert.throws(() => normalizeQuality("hd"), /must be one of auto, low, medium, high/);
});

function message(role, ...blocks) {
  return { role, content: blocks, timestamp: 0 };
}
const image = (bytes, mimeType = "image/png") => ({ type: "image", data: bytes.toString("base64"), mimeType });

test("num_last_images_to_include picks the newest images, oldest first", async () => {
  const first = pngBytes(1, 1);
  const second = jpegBytes(2, 2);
  const third = webpBytes(3, 3);
  const fourth = gifBytes(4, 4);
  const history = [
    message("user", { type: "text", text: "here" }, image(first)),
    message("assistant", { type: "text", text: "ok" }),
    message("toolResult", { type: "text", text: "generated" }, image(second, "image/jpeg")),
    { role: "user", content: "plain string content", timestamp: 0 },
    message("user", image(third, "image/webp"), image(fourth, "image/gif")),
  ];
  const prepared = await prepareImageRequest({ prompt: "merge", num_last_images_to_include: 3 }, { ...options, history });
  assert.equal(prepared.operation, "edits");
  assert.deepEqual(prepared.body.images, [
    { image_url: `data:image/jpeg;base64,${second.toString("base64")}` },
    { image_url: `data:image/webp;base64,${third.toString("base64")}` },
    { image_url: `data:image/gif;base64,${fourth.toString("base64")}` },
  ]);
  assert.deepEqual(prepared.inputImages.map((info) => [info.source, info.mimeType]), [
    ["conversation", "image/jpeg"],
    ["conversation", "image/webp"],
    ["conversation", "image/gif"],
  ]);
});

test("conversation images: the sniffed type wins over the declared MIME, and shortfalls are reported", () => {
  const [only] = recentConversationImages([message("user", image(pngBytes(1, 1), "image/jpeg"))], 1);
  assert.match(only.imageUrl, /^data:image\/png;base64,/);
  assert.throws(
    () => recentConversationImages([message("user", image(pngBytes(1, 1)))], 2),
    /requested the last 2 conversation images, but only 1 were available/,
  );
  assert.throws(
    () => recentConversationImages([message("user", { type: "image", data: Buffer.from("junk").toString("base64") })], 1),
    /only 0 were available/,
  );
});

test("resolveInputPath strips @, expands ~ and resolves relative paths", () => {
  assert.equal(resolveInputPath("@img/a.png", "/work"), "/work/img/a.png");
  assert.equal(resolveInputPath("/abs/a.png", "/work"), "/abs/a.png");
  assert.equal(resolveInputPath("~/a.png", "/work"), join(homedir(), "a.png"));
});

test("resolveImageModel defaults to gpt-image-2 and honors CLIPROXYAPI_IMAGE_MODEL", () => {
  assert.equal(resolveImageModel({}), "gpt-image-2");
  assert.equal(resolveImageModel({ CLIPROXYAPI_IMAGE_MODEL: " gpt-image-2.6 " }), "gpt-image-2.6");
  assert.equal(resolveImageModel({ CLIPROXYAPI_IMAGE_MODEL: "  " }), "gpt-image-2");
});
