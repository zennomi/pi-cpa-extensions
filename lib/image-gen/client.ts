/**
 * `image_gen` backend: sends the Codex-compatible Images API request to CLIProxyAPI (`/v1/images/generations`
 * or `/v1/images/edits`), which routes `gpt-image-*` models directly to ChatGPT's `codex/images/*` endpoints with
 * a Codex OAuth credential it holds. Decodes the first image, saves it, and maps failures to safe messages.
 *
 * No retries: the proxy already selects and rotates credentials, and a retried generation costs quota.
 */
import { cpaApiPost, type ApiResponse } from "../cpa/api.ts";
import { resolveCpaApiConnection, type CpaApiConnection, type CpaEnv } from "../cpa/config.ts";
import { CpaHttpError, INVALID_JSON_RESPONSE, retryAfterMs, type CpaFetch } from "../cpa/http.ts";
import { errorMessage, isRecord, nonEmptyString } from "../cpa/util.ts";
import { defaultImageDir, imageDimensions, saveImageArtifact, sniffImageMime, type ImageMimeType } from "./artifact.ts";
import {
  prepareImageRequest,
  resolveImageModel,
  type ImageGenArgs,
  type ImageOperation,
  type InputImageInfo,
} from "./request.ts";

export const IMAGE_REQUEST_TIMEOUT_MS = 10 * 60_000;

export interface ImageGenContext {
  sessionId: string;
  toolCallId: string;
  cwd: string;
  /** Model-visible conversation messages, oldest first (for `num_last_images_to_include`). */
  history?: ReadonlyArray<unknown>;
}

export interface ImageGenDeps {
  env?: CpaEnv;
  fetchImpl?: CpaFetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Save directory override (defaults to `defaultImageDir(env)`). */
  outputDir?: string;
}

export interface ImageGenResult {
  /** Saved file; undefined when saving failed (see `saveError`). */
  path?: string;
  saveError?: string;
  mimeType: ImageMimeType;
  bytes: number;
  width?: number;
  height?: number;
  /** Canonical base64 of the image (for the tool's image content block; never put it in details). */
  base64: string;
  model: string;
  operation: ImageOperation;
  background: string;
  size: string;
  quality: string;
  revisedPrompt?: string;
  inputImages: InputImageInfo[];
  /** `X-CPA-TRACE-ID` (`timestamp-auth_index-request_id`) when the proxy sends it. */
  traceId?: string;
  imagegenRequestId?: string;
}

const OUTPUT_FORMAT_MIME: Record<string, ImageMimeType> = {
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const API_KEY_SOURCES = "CLIPROXYAPI_API_KEY or `apiKey` in ~/.pi/agent/cliproxyapi.json";

function formatDelay(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 120 ? `${minutes}m` : `${Math.ceil(minutes / 60)}h`;
}

/** Safe, actionable message for a non-2xx proxy response (status, sanitized server message, hint). */
export function describeHttpError(error: CpaHttpError, connection: CpaApiConnection, model: string): string {
  let head = `image generation failed: CLIProxyAPI returned HTTP ${error.status}`;
  if (error.detail) head += `: ${error.detail}`;
  let hint: string | undefined;
  switch (error.status) {
    case 401:
      hint =
        connection.apiKey
          ? `The CPA API key was rejected; check ${API_KEY_SOURCES}.`
          : `No CPA API key is configured for ${connection.baseUrl}; set ${API_KEY_SOURCES} (a key from that file is only sent to loopback proxies or to the file's own baseUrl).`;
      break;
    case 403:
      hint = `The CPA API key was refused, or the account behind the proxy cannot use ${model}.`;
      break;
    case 404:
      hint =
        "The proxy's images endpoints are missing or disabled (codex `disable-image-generation: true`), or this CLIProxyAPI build predates /v1/images/*.";
      break;
    case 429: {
      const wait = retryAfterMs(error.retryAfter);
      hint = `Image generation usage limit reached${wait !== undefined ? `; retry after ${formatDelay(wait)}` : ""}.`;
      break;
    }
  }
  return hint ? `${head.replace(/[.\s]+$/, "")}. ${hint}` : head;
}

function firstImage(data: unknown): { b64: string; revisedPrompt?: string } | undefined {
  if (!isRecord(data) || !Array.isArray(data.data)) return undefined;
  for (const item of data.data) {
    if (isRecord(item) && nonEmptyString(item.b64_json)) {
      return { b64: item.b64_json, revisedPrompt: nonEmptyString(item.revised_prompt) ? item.revised_prompt : undefined };
    }
  }
  return undefined;
}

function responseString(data: unknown, key: string): string | undefined {
  return isRecord(data) && nonEmptyString(data[key]) ? data[key] : undefined;
}

/** Generates (or edits) one image through CLIProxyAPI and saves it; throws `Error` with a model-safe message. */
export async function generateImage(args: ImageGenArgs, context: ImageGenContext, deps: ImageGenDeps = {}): Promise<ImageGenResult> {
  const env = deps.env ?? process.env;
  const model = resolveImageModel(env);
  const prepared = await prepareImageRequest(args, { model, cwd: context.cwd, history: context.history });
  const connection = resolveCpaApiConnection(env);
  const timeoutMs = deps.timeoutMs ?? IMAGE_REQUEST_TIMEOUT_MS;

  let response: ApiResponse<unknown>;
  try {
    response = await cpaApiPost<unknown>(connection.baseUrl, connection.apiKey, `images/${prepared.operation}`, prepared.body, {
      signal: deps.signal,
      timeoutMs,
      fetchImpl: deps.fetchImpl,
    });
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    if (error instanceof CpaHttpError) throw new Error(describeHttpError(error, connection, model));
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error(`image generation timed out after ${formatDelay(timeoutMs)}`);
    }
    if (error instanceof Error && error.message === INVALID_JSON_RESPONSE) {
      throw new Error("image generation failed: CLIProxyAPI returned an invalid JSON response");
    }
    throw new Error(`image generation failed: cannot reach CLIProxyAPI at ${connection.baseUrl} (${errorMessage(error)})`);
  }

  const image = firstImage(response.data);
  if (!image) throw new Error("image generation returned no image data");
  const bytes = Buffer.from(image.b64.replace(/\s+/g, ""), "base64");
  const outputFormat = responseString(response.data, "output_format")?.toLowerCase();
  const mimeType = sniffImageMime(bytes) ?? (outputFormat ? OUTPUT_FORMAT_MIME[outputFormat] : undefined);
  if (!mimeType || bytes.byteLength === 0) {
    throw new Error("image generation returned data that is not a PNG, JPEG, WebP or GIF image");
  }

  const result: ImageGenResult = {
    mimeType,
    bytes: bytes.byteLength,
    base64: bytes.toString("base64"),
    model,
    operation: prepared.operation,
    background: responseString(response.data, "background") ?? prepared.body.background,
    size: responseString(response.data, "size") ?? prepared.body.size,
    quality: responseString(response.data, "quality") ?? prepared.body.quality,
    inputImages: prepared.inputImages,
  };
  const dimensions = imageDimensions(bytes);
  if (dimensions) Object.assign(result, dimensions);
  if (image.revisedPrompt) result.revisedPrompt = image.revisedPrompt;
  const traceId = response.headers.get("x-cpa-trace-id");
  if (traceId) result.traceId = traceId;
  const imagegenRequestId = response.headers.get("x-codex-imagegen-request-id");
  if (imagegenRequestId) result.imagegenRequestId = imagegenRequestId;

  try {
    result.path = await saveImageArtifact(deps.outputDir ?? defaultImageDir(env), context.sessionId, context.toolCallId, mimeType, bytes);
  } catch (error) {
    result.saveError = errorMessage(error);
  }
  return result;
}
