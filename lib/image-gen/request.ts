/**
 * Builds Codex-compatible Images API requests for `image_gen`.
 *
 * Mirrors Codex `ext/image-generation/src/tool.rs` (rust-v0.177.3): a new image posts
 * `{prompt, background, model, quality, size}` to `images/generations`; an edit adds
 * `images: [{image_url: "data:…"}]` (at most 5) and posts to `images/edits`. No `n`, `stream` or `output_format`.
 * Unlike Codex, `size` and `quality` are optional arguments (Codex hardcodes `auto`), validated before sending.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { CpaEnv } from "../cpa/config.ts";
import { errorMessage, expandHome, isRecord, nonEmptyString } from "../cpa/util.ts";
import { isImageMimeType, sniffImageMime, type ImageMimeType } from "./artifact.ts";

export const DEFAULT_IMAGE_MODEL = "gpt-image-2";
export const MAX_INPUT_IMAGES = 5;
export const MAX_INPUT_IMAGE_BYTES = 50 * 1024 * 1024;
export const IMAGE_QUALITIES = ["auto", "low", "medium", "high"] as const;
export type ImageQuality = (typeof IMAGE_QUALITIES)[number];
export type ImageBackground = "opaque" | "transparent";
export type ImageOperation = "generations" | "edits";

/** `gpt-image-2` size limits (Codex imagegen skill, "gpt-image-2 guidance"). */
export const GPT_IMAGE_2_SIZE_LIMITS = {
  multipleOf: 16,
  maxEdge: 3840,
  maxRatio: 3,
  minPixels: 655_360,
  maxPixels: 8_294_400,
} as const;

/** Tool arguments as the model sends them (validated again here; the schema is not trusted alone). */
export interface ImageGenArgs {
  prompt: string;
  transparent_background?: boolean;
  size?: string;
  quality?: string;
  referenced_image_paths?: string[];
  num_last_images_to_include?: number;
}

export interface ImageRequestBody {
  images?: Array<{ image_url: string }>;
  prompt: string;
  background: ImageBackground;
  model: string;
  quality: ImageQuality;
  size: string;
}

export interface InputImageInfo {
  source: "path" | "conversation";
  /** Absolute path, for `referenced_image_paths`. */
  path?: string;
  mimeType: ImageMimeType;
  bytes: number;
  sha256: string;
}

export interface PreparedImageRequest {
  operation: ImageOperation;
  body: ImageRequestBody;
  inputImages: InputImageInfo[];
}

export interface PrepareOptions {
  model: string;
  /** Directory that relative `referenced_image_paths` resolve against. */
  cwd: string;
  /** Model-visible conversation messages, oldest first (for `num_last_images_to_include`). */
  history?: ReadonlyArray<unknown>;
}

/** `CLIPROXYAPI_IMAGE_MODEL` or `gpt-image-2`. */
export function resolveImageModel(env: CpaEnv = process.env): string {
  return env.CLIPROXYAPI_IMAGE_MODEL?.trim() || DEFAULT_IMAGE_MODEL;
}

function baseModel(model: string): string {
  const trimmed = model.trim().toLowerCase();
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

export function isGptImage2Family(model: string): boolean {
  return baseModel(model).startsWith("gpt-image-2");
}

/** Returns `auto` or a normalized `WxH`; throws with every violated `gpt-image-2` constraint. */
export function normalizeSize(raw: string | undefined, model: string): string {
  const value = raw?.trim().toLowerCase();
  if (!value || value === "auto") return "auto";
  const match = /^(\d{1,5})\s*[x×]\s*(\d{1,5})$/.exec(value);
  if (!match) {
    throw new Error(`\`size\` must be "auto" or WIDTHxHEIGHT such as 1536x1024, got ${JSON.stringify(raw)}`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width <= 0 || height <= 0) throw new Error(`\`size\` must have positive edges, got ${JSON.stringify(raw)}`);
  if (isGptImage2Family(model)) {
    const limits = GPT_IMAGE_2_SIZE_LIMITS;
    const problems: string[] = [];
    if (width % limits.multipleOf || height % limits.multipleOf) problems.push(`both edges must be multiples of ${limits.multipleOf}`);
    if (Math.max(width, height) > limits.maxEdge) problems.push(`the longest edge must be at most ${limits.maxEdge}px`);
    if (Math.max(width, height) / Math.min(width, height) > limits.maxRatio) {
      problems.push(`the long-to-short ratio must be at most ${limits.maxRatio}:1`);
    }
    const pixels = width * height;
    if (pixels < limits.minPixels || pixels > limits.maxPixels) {
      problems.push(`total pixels must be between ${limits.minPixels.toLocaleString("en-US")} and ${limits.maxPixels.toLocaleString("en-US")}`);
    }
    if (problems.length > 0) throw new Error(`invalid \`size\` ${width}x${height} for ${model}: ${problems.join("; ")}`);
  }
  return `${width}x${height}`;
}

export function normalizeQuality(raw: string | undefined): ImageQuality {
  const value = raw?.trim().toLowerCase() || "auto";
  if ((IMAGE_QUALITIES as ReadonlyArray<string>).includes(value)) return value as ImageQuality;
  throw new Error(`\`quality\` must be one of ${IMAGE_QUALITIES.join(", ")}, got ${JSON.stringify(raw)}`);
}

/** Validates the image-selection arguments with Codex's error messages; returns the normalized selection. */
export function imageSelection(args: ImageGenArgs): { paths: string[]; count?: number } {
  const paths = args.referenced_image_paths ?? [];
  if (!Array.isArray(paths) || paths.some((path) => !nonEmptyString(path))) {
    throw new Error("`referenced_image_paths` must be a list of non-empty paths");
  }
  if (paths.length > MAX_INPUT_IMAGES) {
    throw new Error(`\`referenced_image_paths\` must contain at most ${MAX_INPUT_IMAGES} paths`);
  }
  const count = args.num_last_images_to_include;
  if (count === undefined || count === null) return { paths };
  if (paths.length > 0) {
    throw new Error("provide only one of `referenced_image_paths` or `num_last_images_to_include`");
  }
  if (!Number.isInteger(count) || count < 1 || count > MAX_INPUT_IMAGES) {
    throw new Error(`\`num_last_images_to_include\` must be between 1 and ${MAX_INPUT_IMAGES}`);
  }
  return { paths, count };
}

/** Strips a leading `@` (some models add it), expands `~` and resolves against `cwd`. */
export function resolveInputPath(raw: string, cwd: string): string {
  const path = expandHome(raw.trim().replace(/^@/, ""));
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

function dataUrl(mime: ImageMimeType, base64: string): string {
  return `data:${mime};base64,${base64}`;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface LoadedImage {
  imageUrl: string;
  info: InputImageInfo;
}

/** Reads one local image (PNG/JPEG/WebP/GIF, at most 50 MB) into a data URL. */
export async function loadPathImage(raw: string, cwd: string): Promise<LoadedImage> {
  const path = resolveInputPath(raw, cwd);
  let bytes: Buffer;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error("not a regular file");
    if (info.size > MAX_INPUT_IMAGE_BYTES) throw new Error(`file is larger than ${MAX_INPUT_IMAGE_BYTES / 1024 / 1024} MB`);
    bytes = await readFile(path);
  } catch (error) {
    throw new Error(`unable to read referenced image at \`${path}\`: ${errorMessage(error)}`);
  }
  const mime = sniffImageMime(bytes);
  if (!mime) {
    throw new Error(`unable to process referenced image at \`${path}\`: unsupported image type (expected PNG, JPEG, WebP or GIF)`);
  }
  return {
    imageUrl: dataUrl(mime, bytes.toString("base64")),
    info: { source: "path", path, mimeType: mime, bytes: bytes.byteLength, sha256: sha256(bytes) },
  };
}

function imageBlocks(message: unknown): Array<{ data: string; mimeType?: string }> {
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  const blocks: Array<{ data: string; mimeType?: string }> = [];
  for (const block of message.content) {
    if (isRecord(block) && block.type === "image" && nonEmptyString(block.data)) {
      blocks.push({ data: block.data, mimeType: typeof block.mimeType === "string" ? block.mimeType : undefined });
    }
  }
  return blocks;
}

/**
 * The newest `count` image blocks in the conversation (user attachments, tool results such as earlier
 * `image_gen` outputs, extension messages), returned oldest first, like Codex `recent_images`.
 */
export function recentConversationImages(history: ReadonlyArray<unknown>, count: number): LoadedImage[] {
  const newestFirst: LoadedImage[] = [];
  outer: for (let index = history.length - 1; index >= 0; index--) {
    const blocks = imageBlocks(history[index]);
    for (let blockIndex = blocks.length - 1; blockIndex >= 0; blockIndex--) {
      const block = blocks[blockIndex]!;
      const base64 = block.data.replace(/\s+/g, "");
      const bytes = Buffer.from(base64, "base64");
      const mime = sniffImageMime(bytes) ?? (isImageMimeType(block.mimeType) ? block.mimeType : undefined);
      if (!mime || bytes.byteLength === 0 || bytes.byteLength > MAX_INPUT_IMAGE_BYTES) continue;
      newestFirst.push({
        imageUrl: dataUrl(mime, base64),
        info: { source: "conversation", mimeType: mime, bytes: bytes.byteLength, sha256: sha256(bytes) },
      });
      if (newestFirst.length === count) break outer;
    }
  }
  if (newestFirst.length !== count) {
    throw new Error(`requested the last ${count} conversation images, but only ${newestFirst.length} were available`);
  }
  return newestFirst.reverse();
}

/** Validates the arguments, loads input images and returns the endpoint plus the exact JSON body to send. */
export async function prepareImageRequest(args: ImageGenArgs, options: PrepareOptions): Promise<PreparedImageRequest> {
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) throw new Error("`prompt` must not be empty");
  const { paths, count } = imageSelection(args);
  const base = {
    prompt,
    background: (args.transparent_background === true ? "transparent" : "opaque") as ImageBackground,
    model: options.model,
    quality: normalizeQuality(args.quality),
    size: normalizeSize(args.size, options.model),
  };

  let images: LoadedImage[] = [];
  if (paths.length > 0) {
    for (const path of paths) images.push(await loadPathImage(path, options.cwd));
  } else if (count !== undefined) {
    images = recentConversationImages(options.history ?? [], count);
  }

  if (images.length === 0) return { operation: "generations", body: base, inputImages: [] };
  return {
    operation: "edits",
    body: { images: images.map((image) => ({ image_url: image.imageUrl })), ...base },
    inputImages: images.map((image) => image.info),
  };
}
