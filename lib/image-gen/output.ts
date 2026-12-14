/**
 * Model-facing text, structured details and one-line UI summaries for `image_gen` results.
 * Details never carry image bytes, so session files and codemode scripts stay small.
 */
import type { ImageGenResult } from "./client.ts";
import { imageOutputHint } from "./artifact.ts";
import type { ImageGenArgs, InputImageInfo } from "./request.ts";

export interface ImageGenDetails {
  ok: boolean;
  path?: string;
  saveError?: string;
  mimeType?: string;
  bytes?: number;
  width?: number;
  height?: number;
  model?: string;
  operation?: string;
  background?: string;
  size?: string;
  quality?: string;
  revisedPrompt?: string;
  inputImages?: InputImageInfo[];
  traceId?: string;
  imagegenRequestId?: string;
  error?: string;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function dimensions(details: Pick<ImageGenDetails, "width" | "height" | "size">): string | undefined {
  if (details.width && details.height) return `${details.width}x${details.height}`;
  return details.size && details.size !== "auto" ? details.size : undefined;
}

function formatName(mimeType: string | undefined): string | undefined {
  return mimeType?.replace(/^image\//, "").toUpperCase();
}

export function successDetails(result: ImageGenResult): ImageGenDetails {
  const { base64: _base64, ...rest } = result;
  return { ok: true, ...rest };
}

export function failureDetails(error: string): ImageGenDetails {
  return { ok: false, error };
}

/** Text content sent to the model next to the image block. */
export function successText(result: ImageGenResult): string {
  const lines: string[] = [];
  const hint = result.path ? imageOutputHint(result.path) : undefined;
  if (result.path) lines.push(hint ?? `Generated image saved to ${result.path}.`);
  else {
    lines.push(
      `The generated image could not be saved to disk (${result.saveError ?? "unknown error"}). It is attached to this result and already displayed to the user.`,
    );
  }
  const facts = [
    dimensions(result),
    formatName(result.mimeType),
    formatBytes(result.bytes),
    `model ${result.model}`,
    result.quality ? `quality ${result.quality}` : undefined,
    result.background ? `background ${result.background}` : undefined,
    result.inputImages.length > 0 ? `edited from ${result.inputImages.length} input image${result.inputImages.length === 1 ? "" : "s"}` : undefined,
  ].filter(Boolean);
  lines.push(`Image: ${facts.join(", ")}.`);
  if (result.revisedPrompt) lines.push(`Revised prompt: ${result.revisedPrompt}`);
  return lines.join("\n");
}

/** Short call header flags: edit mode, transparency, non-default size/quality. */
export function callFlags(args: Partial<ImageGenArgs>): string[] {
  const flags: string[] = [];
  const paths = Array.isArray(args.referenced_image_paths) ? args.referenced_image_paths.length : 0;
  if (paths > 0) flags.push(`edit ×${paths}`);
  else if (typeof args.num_last_images_to_include === "number") flags.push(`edit last ${args.num_last_images_to_include}`);
  if (args.transparent_background === true) flags.push("transparent");
  if (typeof args.size === "string" && args.size.trim() && args.size.trim().toLowerCase() !== "auto") flags.push(args.size.trim());
  if (typeof args.quality === "string" && args.quality.trim() && args.quality.trim().toLowerCase() !== "auto") {
    flags.push(`quality ${args.quality.trim().toLowerCase()}`);
  }
  return flags;
}

/** One-line success summary: path · WxH · size · format. */
export function resultSummary(details: ImageGenDetails): string {
  return [
    details.path ?? `not saved: ${details.saveError ?? "unknown error"}`,
    dimensions(details),
    details.bytes !== undefined ? formatBytes(details.bytes) : undefined,
    formatName(details.mimeType),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Extra lines for the expanded result view. */
export function expandedLines(details: ImageGenDetails): string[] {
  const lines: string[] = [];
  if (details.model) lines.push(`Model: ${details.model} (${details.operation ?? "generations"})`);
  if (details.quality || details.background) {
    lines.push(`Quality: ${details.quality ?? "?"} · Background: ${details.background ?? "?"}`);
  }
  for (const [index, image] of (details.inputImages ?? []).entries()) {
    lines.push(`Input ${index + 1}: ${image.path ?? "conversation image"} (${image.mimeType}, ${formatBytes(image.bytes)})`);
  }
  if (details.revisedPrompt) lines.push(`Revised prompt: ${details.revisedPrompt}`);
  if (details.traceId) lines.push(`CPA trace: ${details.traceId}`);
  if (details.imagegenRequestId) lines.push(`Imagegen request: ${details.imagegenRequestId}`);
  return lines;
}
