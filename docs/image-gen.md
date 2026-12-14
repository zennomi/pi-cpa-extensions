# image-gen extension

`extensions/image-gen/index.ts` adds the `image_gen` tool: Codex's built-in image generation in pi. It sends
the same Images API request as Codex (`gpt-image-2`, `quality: auto`, `size: auto`, opaque or transparent
background) to CLIProxyAPI. CLIProxyAPI routes it to ChatGPT's `codex/images/*` endpoints using a Codex
account it holds. pi needs no OpenAI API key, and no Responses API call or extra chat model is involved.

The extension also ships the `image-gen` skill, which tells the model how to write the prompt and how to handle
edits, transparency, and saving.

## Request path

```text
pi image_gen ──► CLIProxyAPI  POST /v1/images/generations   (or /v1/images/edits)
                 │  a gpt-image-* model goes to the Codex executor's direct route
                 ▼
                 chatgpt.com/backend-api/codex/images/generations   (or /images/edits)
```

- A **new image** sends this body (it is the body Codex's own integration test expects):

  ```json
  { "prompt": "…", "background": "opaque", "model": "gpt-image-2", "quality": "auto", "size": "auto" }
  ```

  The tool sends no `n`, `stream`, or `output_format`.
- An **edit or reference** request adds `"images": [{ "image_url": "data:image/png;base64,…" }]` (at most 5)
  and posts to `/v1/images/edits`.
- The request carries `Authorization: Bearer <CPA client API key>`, and the proxy chooses the Codex credential.
  CPA's own routing works as usual: credential rotation, `codex-base-url` overrides, and
  `disable-image-generation`.
- Requests time out after 10 minutes, and the tool cancels them when the turn is aborted. Failed requests are
  **not retried**, because CPA already handles credential failover and a retry would spend more image quota.

## Tool parameters

| Parameter | Default | Notes |
| --- | --- | --- |
| `prompt` | required | The final prompt. The model rewrites the user's request into a structured spec (see the skill). |
| `transparent_background` | `false` | Maps to `background: "transparent"` or `"opaque"`. |
| `size` | `auto` | `auto` or `WIDTHxHEIGHT`. For `gpt-image-2*`, the tool checks the size before sending: edges must be multiples of 16, the longest edge at most 3840, the ratio at most 3:1, and the total between 655,360 and 8,294,400 pixels. |
| `quality` | `auto` | `auto`, `low`, `medium`, or `high`. |
| `referenced_image_paths` | — | Up to 5 local PNG/JPEG/WebP/GIF files, each at most 50 MB, given as absolute paths or relative to the working directory. Switches to the edit endpoint. |
| `num_last_images_to_include` | — | 1 to 5. Takes the newest images in the model-visible conversation (attachments and earlier `image_gen` results) and sends them oldest first. Switches to the edit endpoint. |

`referenced_image_paths` and `num_last_images_to_include` cannot be combined. These arguments, their limits,
and their error messages match Codex `image_gen.imagegen`. Codex hardcodes `size` and `quality` to `auto`;
here they are optional arguments.

## Result

- The image is saved to `~/.pi/agent/generated_images/<session-id>/<tool-call-id>.<ext>`, or under
  `CLIPROXYAPI_IMAGE_DIR` if set. Directories are created with mode 0700 and files with 0600. An existing file is
  never overwritten: the tool writes `<call>-2.png` and so on instead. The extension comes from the image bytes
  (PNG, JPEG, WebP, or GIF).
- The model receives the image itself, so it can check the result, together with Codex's path hint: the saved
  path, copy the file rather than move it, and the image is already displayed. pi shows the image inline.
- `details` and `structuredContent` (the tool declares an `outputSchema`) contain `ok`, `path`, `mimeType`,
  `bytes`, `width`, `height`, `model`, `operation`, `background`, `size`, `quality`, `revisedPrompt`,
  `inputImages` (source, path, MIME type, bytes, sha256), and `traceId` (`X-CPA-TRACE-ID`). They never contain
  image bytes, so codemode scripts receive the path.
- If saving fails, the result still contains the image and reports the error in `saveError`.

Errors are returned as tool errors with a short message. The message includes the HTTP status, the proxy's error
text (trimmed, with the API key redacted), and a hint:

| Status | Hint |
| --- | --- |
| 401 | Set `CLIPROXYAPI_API_KEY`, or `apiKey` in `~/.pi/agent/cliproxyapi.json` (see below). |
| 403 | The key was refused, or the account cannot use the model. |
| 404 | The images endpoints are disabled (`disable-image-generation: true`), or the CPA build predates `/v1/images/*`. |
| 429 | The usage limit was reached, with the `Retry-After` delay when the proxy sends one. |

## Configuration

The proxy address follows the [shared CPA connection](../README.md#shared-cpa-connection).

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLIPROXYAPI_API_KEY` | `apiKey` from `~/.pi/agent/cliproxyapi.json` | CPA client API key (one of the proxy's `api-keys`) for `/v1/*`. |
| `CLIPROXYAPI_IMAGE_MODEL` | `gpt-image-2` | Image model. CPA routes `gpt-image-1.5`, `gpt-image-2`, `gpt-image-2.5[-flare\|-sunburst]`, and `gpt-image-2.6[-flare\|-sunburst]` directly. Whether a model is available depends on the account. |
| `CLIPROXYAPI_IMAGE_DIR` | `~/.pi/agent/generated_images` | Where generated images are saved. |

**API key scoping.** `CLIPROXYAPI_API_KEY` from the environment is sent to whichever proxy resolves. The
`apiKey` in `cliproxyapi.json` is the same file `@router-for-me/pi-cliproxyapi-provider` uses. It is sent
only to loopback proxies, or to the host that the same file declares as its `baseUrl`, the same rule as the
management key. Keys saved by pi's `/login` (`auth.json`) are not read. A proxy that does not require client
keys works without one.

## The `image-gen` skill

`skills/image-gen/` is a port of the Codex `imagegen` system skill (Apache-2.0, attribution included). It keeps
only the built-in tool mode. It covers:

- when to use the tool and when not to, and how to tell a generation from an edit
- the use-case taxonomy and the labeled prompt schema
- the specificity and augmentation policy and transparent output
- size and quality guidance for the `gpt-image-2` limits
- one call per asset, and the save-path policy: copy project assets into the workspace and never overwrite them
- the failure policy: report the error, with no silent SVG or Python fallback

`references/prompting.md` and `references/sample-prompts.md` carry the Codex prompting principles and recipes.

The extension adds the skill through `resources_discover`, so it is available whenever the tool is loaded. That
includes a symlinked checkout under `~/.pi/agent/extensions/`, which loads only `pi.extensions`. The skill is
deliberately absent from `pi.skills`, so it is never discovered twice. To force it, run `/skill:image-gen`.

## Source reference

- Codex `rust-v0.177.3`: [`ext/image-generation/src/tool.rs`](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/ext/image-generation/src/tool.rs)
  (arguments, request shape, `recent_images`),
  [`backend.rs`](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/ext/image-generation/src/backend.rs),
  [`artifact.rs`](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/ext/image-generation/src/artifact.rs)
  (path layout and output hint), and the
  [`imagegen` skill](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/skills/src/assets/samples/imagegen/SKILL.md).
- CLIProxyAPI `f545229`: [`sdk/api/handlers/openai/openai_images_handlers.go`](https://github.com/router-for-me/CLIProxyAPI/blob/f545229/sdk/api/handlers/openai/openai_images_handlers.go)
  (`ImagesGenerations` and `ImagesEdits` with `isCodexImagesToolModel`) and
  [`internal/runtime/executor/codex_openai_images.go`](https://github.com/router-for-me/CLIProxyAPI/blob/f545229/internal/runtime/executor/codex_openai_images.go)
  (`executeDirectOpenAIImage`).

## Tests

The tests in `tests/image-gen/` stub `fetch` and use temporary directories. They cover:

- the exact request bodies
- argument and size validation
- path and conversation images
- key scoping
- error messages, checking that no key leaks
- file modes and the rule against overwriting
- renderers, skill discovery, and the skill's frontmatter

They send no real requests and spend no quota.
