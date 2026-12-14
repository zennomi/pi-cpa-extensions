/**
 * Generated-image artifacts: MIME sniffing, the saved-file layout (`<dir>/<session-id>/<tool-call-id>.<ext>`,
 * like Codex `generated_images/<session>/<call>.png`), non-destructive writes and the model-facing path hint.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { agentDir, type CpaEnv } from "../cpa/config.ts";
import { expandHome } from "../cpa/util.ts";

export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

export const GENERATED_IMAGES_DIR = "generated_images";
const MAX_OUTPUT_HINT_BYTES = 1024;
const MAX_SAVE_ATTEMPTS = 100;

const EXTENSIONS: Record<ImageMimeType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function startsWith(bytes: Uint8Array, signature: ReadonlyArray<number>, offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

/** Detects PNG/JPEG/WebP/GIF from magic bytes; anything else yields undefined. */
export function sniffImageMime(bytes: Uint8Array): ImageMimeType | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return undefined;
}

export function isImageMimeType(value: unknown): value is ImageMimeType {
  return typeof value === "string" && (IMAGE_MIME_TYPES as ReadonlyArray<string>).includes(value);
}

export function extensionForMime(mime: ImageMimeType): string {
  return EXTENSIONS[mime];
}

/** Width and height from a PNG IHDR, GIF screen descriptor, JPEG SOFn or WebP VP8/VP8L/VP8X header. */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mime = sniffImageMime(bytes);
  try {
    if (mime === "image/png" && bytes.length >= 24) return { width: view.getUint32(16), height: view.getUint32(20) };
    if (mime === "image/gif" && bytes.length >= 10) return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    if (mime === "image/webp" && bytes.length >= 30) {
      const chunk = String.fromCharCode(...bytes.subarray(12, 16));
      if (chunk === "VP8X") {
        const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
        const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
        return { width, height };
      }
      if (chunk === "VP8L") {
        const bits = view.getUint32(21, true);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    }
    if (mime === "image/jpeg") {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) return undefined;
        const marker = bytes[offset + 1]!;
        const length = view.getUint16(offset + 2);
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof) return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
        offset += 2 + length;
      }
    }
  } catch {
    // truncated header
  }
  return undefined;
}

/** Codex `artifact.rs` sanitizing: keep ASCII alphanumerics, `-` and `_`; replace the rest with `_`. */
export function sanitizePathSegment(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9_-]/g, "_");
  return sanitized || "generated_image";
}

/** `CLIPROXYAPI_IMAGE_DIR` (absolute, or relative to the process cwd; `~` expanded) or `<agentDir>/generated_images`. */
export function defaultImageDir(env: CpaEnv = process.env): string {
  const configured = env.CLIPROXYAPI_IMAGE_DIR?.trim();
  if (configured) return resolve(expandHome(configured));
  return join(agentDir(env), GENERATED_IMAGES_DIR);
}

export function imageArtifactPath(root: string, sessionId: string, callId: string, mime: ImageMimeType, attempt = 0): string {
  const suffix = attempt > 0 ? `-${attempt + 1}` : "";
  return join(root, sanitizePathSegment(sessionId), `${sanitizePathSegment(callId)}${suffix}.${extensionForMime(mime)}`);
}

/**
 * Writes the image under `root` without ever replacing an existing file (`<call>.png`, then `<call>-2.png`, …).
 * Created directories get mode 0700 and the file 0600. Returns the absolute path written.
 */
export async function saveImageArtifact(
  root: string,
  sessionId: string,
  callId: string,
  mime: ImageMimeType,
  bytes: Uint8Array,
): Promise<string> {
  for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
    const path = imageArtifactPath(root, sessionId, callId, mime, attempt);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("too many existing files with the same name");
}

/** Codex's model-facing output hint; omitted (undefined) when it would exceed 1 KiB. */
export function imageOutputHint(path: string): string | undefined {
  const hint =
    `Generated images are saved to ${dirname(path)} as ${path} by default.\n` +
    "If you need to use a generated image at another path, copy it and leave the original in place unless the user explicitly asks you to delete it.\n" +
    "The generated image is already displayed to the user. There is no need to render it in the final response as a Markdown image or file link.";
  return Buffer.byteLength(hint) <= MAX_OUTPUT_HINT_BYTES ? hint : undefined;
}
