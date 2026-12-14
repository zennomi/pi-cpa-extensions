/**
 * `image_gen`: Codex's built-in image tool for pi, served by CLIProxyAPI.
 *
 * Sends the same Images API request Codex sends (`gpt-image-2`, `background`, `quality`/`size` defaulting to
 * `auto`) to the proxy's `/v1/images/generations` or `/v1/images/edits`, which routes it straight to ChatGPT's
 * `codex/images/*` endpoints with a Codex credential. The model writes the prompt itself, guided by the bundled
 * `image-gen` skill (contributed through `resources_discover`). See docs/image-gen.md.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static, type TSchema } from "typebox";
import { errorMessage } from "../../lib/cpa/util.ts";
import { generateImage } from "../../lib/image-gen/client.ts";
import {
  callFlags,
  expandedLines,
  failureDetails,
  resultSummary,
  successDetails,
  successText,
  type ImageGenDetails,
} from "../../lib/image-gen/output.ts";
import {
  DEFAULT_IMAGE_MODEL,
  GPT_IMAGE_2_SIZE_LIMITS as limits,
  IMAGE_QUALITIES,
  MAX_INPUT_IMAGES,
  resolveImageModel,
  type InputImageInfo,
} from "../../lib/image-gen/request.ts";

export const IMAGE_GEN_TOOL = "image_gen";
const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "image-gen");
const PROMPT_PREVIEW_CHARS = 140;

const DESCRIPTION = `Generate a new raster image from a description, or edit existing images, through CLIProxyAPI's Images API (${DEFAULT_IMAGE_MODEL} by default, the same backend as Codex's built-in image tool). Use it when:

- The user requests an image based on a scene description, such as a diagram, portrait, comic, meme, or any other visual.
- The user wants to modify an attached or previously generated image with specific changes, including adding or removing elements, altering colors, improving quality/resolution, or transforming the style (e.g., cartoon, oil painting).

Guidelines:
- Generation can take a minute or more.
- Write \`prompt\` as a clear, structured spec (see the image-gen skill); quote any in-image text verbatim.
- Set \`transparent_background\` to true when the request calls for a transparent background, including background removal or a cutout; set it to false otherwise. For edits, preserve existing transparency unless the user asks to change it.
- Omit both \`referenced_image_paths\` and \`num_last_images_to_include\` when generating a brand new image.
- For edits, use \`referenced_image_paths\` when every target image has a local file path.
- Use \`num_last_images_to_include\` only when at least one target image has no local file path (for example an image pasted into the chat). Set it to the smallest number of recent conversation images that includes every target image, up to ${MAX_INPUT_IMAGES}. Earlier image_gen results count as conversation images.
- Never provide both \`referenced_image_paths\` and \`num_last_images_to_include\`.
- If neither mechanism can include every target image, ask the user to attach the missing images again.
- Leave \`size\` and \`quality\` at \`auto\` unless the user asks for a specific aspect ratio or resolution, or a quick draft.
- Directly generate the image without reconfirmation or clarification unless required images must be attached again.
- The image is saved under ~/.pi/agent/generated_images/<session>/ and shown to the user; the result names the file.`;

const imageGenParameters = Type.Object({
  prompt: Type.String({
    description: "The full image prompt, already rewritten into a clear spec. Quote any in-image text verbatim.",
  }),
  transparent_background: Type.Optional(
    Type.Boolean({ description: "Whether the output should have a transparent background. Defaults to false." }),
  ),
  size: Type.Optional(
    Type.String({
      description:
        '"auto" (default) or WIDTHxHEIGHT, e.g. 1024x1024, 1536x1024, 1024x1536, 2048x1152, 3840x2160. ' +
        `gpt-image-2: edges multiples of ${limits.multipleOf}, longest edge <= ${limits.maxEdge}, ratio <= ${limits.maxRatio}:1, ` +
        `${limits.minPixels.toLocaleString("en-US")}-${limits.maxPixels.toLocaleString("en-US")} total pixels.`,
    }),
  ),
  quality: Type.Optional(
    Type.String({
      enum: [...IMAGE_QUALITIES],
      description: '"auto" (default); "low" for fast drafts and thumbnails; "medium" or "high" for final assets with dense text.',
    }),
  ),
  referenced_image_paths: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: MAX_INPUT_IMAGES,
      description: "Local image files (PNG, JPEG, WebP or GIF) to edit or use as references, absolute or relative to the working directory.",
    }),
  ),
  num_last_images_to_include: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_INPUT_IMAGES,
      description: "Number of most recent conversation images (attachments, earlier image_gen results) to edit or use as references.",
    }),
  ),
});

type ImageGenParams = Static<typeof imageGenParameters>;

const inputImageSchema = Type.Object({
  source: Type.String(),
  path: Type.Optional(Type.String()),
  mimeType: Type.String(),
  bytes: Type.Number(),
  sha256: Type.String(),
} satisfies Record<keyof InputImageInfo, TSchema>);

const outputSchema = Type.Object({
  ok: Type.Boolean(),
  path: Type.Optional(Type.String({ description: "Saved image file" })),
  saveError: Type.Optional(Type.String()),
  mimeType: Type.Optional(Type.String()),
  bytes: Type.Optional(Type.Number()),
  width: Type.Optional(Type.Number()),
  height: Type.Optional(Type.Number()),
  model: Type.Optional(Type.String()),
  operation: Type.Optional(Type.String()),
  background: Type.Optional(Type.String()),
  size: Type.Optional(Type.String()),
  quality: Type.Optional(Type.String()),
  revisedPrompt: Type.Optional(Type.String()),
  inputImages: Type.Optional(Type.Array(inputImageSchema)),
  traceId: Type.Optional(Type.String()),
  imagegenRequestId: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
} satisfies Record<keyof ImageGenDetails, TSchema>);

interface RenderState {
  startedAt?: number;
  timer?: ReturnType<typeof setInterval>;
}

/** Model-visible conversation messages (after compaction and context edits), oldest first. */
function conversationMessages(ctx: ExtensionContext): unknown[] {
  const manager = ctx.sessionManager;
  try {
    if (typeof manager.buildSessionProjection === "function") return manager.buildSessionProjection().messages;
  } catch {
    // fall back to the raw branch below
  }
  return manager.getBranch().flatMap((entry): unknown[] => {
    if (entry.type === "message") return [entry.message];
    if (entry.type === "custom_message") return [{ role: "custom", content: entry.content }];
    return [];
  });
}

function singleLine(text: string, max: number): string {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

function stopTimer(state: RenderState): void {
  if (state.timer) clearInterval(state.timer);
  state.timer = undefined;
}

export default function (pi: ExtensionAPI) {
  pi.on("resources_discover", () => (existsSync(join(SKILL_DIR, "SKILL.md")) ? { skillPaths: [SKILL_DIR] } : {}));

  pi.registerTool<typeof imageGenParameters, ImageGenDetails, RenderState>({
    name: IMAGE_GEN_TOOL,
    label: "Image Gen",
    description: DESCRIPTION,
    promptSnippet: `image_gen: generate or edit raster images (${DEFAULT_IMAGE_MODEL} via CLIProxyAPI, like Codex's built-in image tool)`,
    promptGuidelines: [
      "Use image_gen to create or edit raster images (photos, illustrations, sprites, mockups, transparent cutouts); read the image-gen skill first for prompt structure, edit semantics and save-path rules.",
      "Call image_gen once per distinct asset or variant; independent image_gen calls in the same turn run in parallel.",
      "If image_gen fails, report its error to the user; do not silently fall back to SVG, HTML/CSS, Python or another image tool unless the user asks.",
    ],
    parameters: imageGenParameters,
    outputSchema,
    async execute(toolCallId, params: ImageGenParams, signal, onUpdate, ctx) {
      const model = resolveImageModel();
      onUpdate?.({
        content: [{ type: "text", text: `Generating image with ${model} via CLIProxyAPI…` }],
        details: { ok: true, model },
      });
      try {
        const result = await generateImage(
          params,
          {
            sessionId: ctx.sessionManager.getSessionId(),
            toolCallId,
            cwd: ctx.cwd,
            history: params.num_last_images_to_include !== undefined ? conversationMessages(ctx) : undefined,
          },
          { signal },
        );
        const details = successDetails(result);
        return {
          content: [
            { type: "text", text: successText(result) },
            { type: "image", data: result.base64, mimeType: result.mimeType },
          ],
          details,
          structuredContent: details satisfies Static<typeof outputSchema>,
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        const message = errorMessage(error);
        const details = failureDetails(message);
        return {
          content: [{ type: "text", text: `${message}\nNo fallback image generation was attempted.` }],
          details,
          structuredContent: details satisfies Static<typeof outputSchema>,
          isError: true,
        };
      }
    },
    renderCall(args, theme, context) {
      if (context.executionStarted && context.state.startedAt === undefined) context.state.startedAt = Date.now();
      let header = theme.fg("toolTitle", theme.bold("image_gen"));
      const flags = callFlags(args ?? {});
      if (flags.length > 0) header += ` ${theme.fg("muted", flags.join(" · "))}`;
      const prompt = typeof args?.prompt === "string" ? args.prompt : "";
      if (!prompt.trim()) return new Text(header, 0, 0);
      const shown = context.expanded ? prompt.trim() : singleLine(prompt, PROMPT_PREVIEW_CHARS);
      return new Text(`${header}\n${theme.fg("accent", shown)}`, 0, 0);
    },
    renderResult(result, options, theme, context) {
      const state = context.state;
      if (options.isPartial) {
        state.startedAt ??= Date.now();
        if (!state.timer) {
          state.timer = setInterval(() => context.invalidate(), 1000);
          state.timer.unref?.();
        }
        const text = result.content.find((item) => item.type === "text")?.text ?? "Generating image…";
        return new Text(theme.fg("muted", `${text} ${formatElapsed(Date.now() - state.startedAt)}`), 0, 0);
      }
      stopTimer(state);
      const details = result.details;
      const elapsedMs = context.durationMs ?? (state.startedAt !== undefined ? Date.now() - state.startedAt : undefined);
      const took = elapsedMs !== undefined ? theme.fg("muted", ` · took ${formatElapsed(elapsedMs)}`) : "";
      if (context.isError || !details?.ok) {
        const message = details?.error ?? result.content.find((item) => item.type === "text")?.text ?? "image generation failed";
        return new Text(`${theme.fg("error", "✗ ")}${theme.fg("error", message)}${took}`, 0, 0);
      }
      const icon = details.path ? theme.fg("success", "✓ ") : theme.fg("warning", "! ");
      let text = `${icon}${theme.fg("toolOutput", resultSummary(details))}${took}`;
      if (options.expanded) {
        const lines = expandedLines(details);
        if (lines.length > 0) text += `\n${theme.fg("muted", lines.join("\n"))}`;
      }
      return new Text(text, 0, 0);
    },
  });
}
