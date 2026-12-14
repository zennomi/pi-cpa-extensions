---
name: image-gen
description: "Generate or edit raster images with the image_gen tool when the task benefits from AI-created bitmap visuals such as photos, illustrations, textures, sprites, mockups, or transparent-background cutouts. Use when pi should create a brand-new image, transform an existing image, or derive visual variants from references, and the output should be a bitmap asset rather than repo-native code or vector. Do not use when the task is better handled by editing existing SVG/vector/code-native assets, extending an established icon or logo system, or building the visual directly in HTML/CSS/canvas."
license: Apache-2.0 (see LICENSE.txt)
compatibility: Requires the image_gen tool from pi-cpa-extensions and a CLIProxyAPI proxy that holds a Codex (ChatGPT) account.
---

# Image Generation Skill

> Adapted from the OpenAI Codex `imagegen` system skill (Codex `rust-v0.177.3`, Apache-2.0, see `LICENSE.txt`).
> Modified for pi: the built-in `image_gen` tool is served by CLIProxyAPI, the Python CLI fallback was removed,
> and `size` and `quality` are tool arguments.

Generates or edits images for the current project (for example website assets, game assets, UI mockups, product mockups, wireframes, logo design, photorealistic images, or infographics).

## The `image_gen` tool

`image_gen` sends the same Images API request as Codex's built-in image tool (`gpt-image-2` by default) through CLIProxyAPI. It needs no OpenAI API key: the proxy uses a Codex (ChatGPT) account it holds. Never ask the user to paste any key into the chat; if the tool reports a missing CPA API key, relay its setup instructions.

Arguments:
- `prompt` (required): the final prompt, written as a structured spec (see [Shared prompt schema](#shared-prompt-schema)).
- `transparent_background`: `true` when the output needs a transparent background (cutouts, background removal, stickers, sprites on alpha). Otherwise `false` (default).
- `size`: `auto` (default) or `WIDTHxHEIGHT`. See [Size and quality](#size-and-quality).
- `quality`: `auto` (default), `low`, `medium`, or `high`. See [Size and quality](#size-and-quality).
- `referenced_image_paths`: up to 5 local image files (PNG, JPEG, WebP, GIF) to edit or use as references.
- `num_last_images_to_include`: 1 to 5, the most recent images in the conversation (attachments and earlier `image_gen` results) to edit or use as references.

Rules:
- Use `image_gen` for normal image generation and editing requests, including transparent-image requests.
- For transparent images, set `transparent_background: true` and preserve the generated alpha.
- The image model is configured outside the conversation (`CLIPROXYAPI_IMAGE_MODEL`, default `gpt-image-2`). Do not promise a different model from a tool call. If the user wants one, tell them about the env var.
- The word `batch` by itself does not mean anything special. If the user asks for many assets or variants, issue one `image_gen` call per requested asset or variant. Independent calls in the same turn run in parallel.
- If `image_gen` fails or is unavailable, report the error to the user. Do not substitute SVG/HTML/canvas placeholders, Python scripts, one-off SDK or HTTP calls, or another image tool unless the user explicitly asks for that fallback.
- The error message says what to fix (for example a missing CPA API key, a disabled images endpoint, or a usage limit with its reset time). Pass it on as is; do not retry in a loop.

Save-path policy:
- `image_gen` saves every image under `~/.pi/agent/generated_images/<session-id>/<tool-call-id>.<ext>` (or `$CLIPROXYAPI_IMAGE_DIR`). The tool result names the exact path and already shows the image to the user.
- `image_gen` has no destination-path argument. If a specific location is needed, generate first and then copy the selected output from `generated_images`.
- Save-path precedence:
  1. If the user names a destination, copy the selected output there.
  2. If the image is meant for the current project, copy the final selected image into the workspace before finishing.
  3. If the image is only for preview or brainstorming, it is already displayed; the file can remain at the default path.
- Never leave a project-referenced asset only at the default `generated_images` path.
- Copy rather than move: leave the original in place unless the user explicitly asks you to delete it.
- Keep the file extension the tool used (the output can be PNG, JPEG, WebP, or GIF). Convert only when the project needs a specific format, and never flatten a transparent PNG to JPEG.
- Do not overwrite an existing asset unless the user explicitly asked for replacement; otherwise create a sibling versioned filename such as `hero-v2.png` or `item-icon-edited.png`.

Shared prompt guidance lives in `references/prompting.md` and `references/sample-prompts.md`.

## When to use
- Generate a new image (concept art, product shot, cover, website hero)
- Generate a new image using one or more reference images for style, composition, or mood
- Edit an existing image (inpainting, lighting or weather transformations, background replacement, object removal, compositing, transparent background)
- Produce many assets or variants for one task

## When not to use
- Extending or matching an existing SVG/vector icon set, logo system, or illustration library inside the repo
- Creating simple shapes, diagrams, wireframes, or icons that are better produced directly in SVG, HTML/CSS, or canvas
- Making a small project-local asset edit when the source file already exists in an editable native format
- Any task where the user clearly wants deterministic code-native output instead of a generated bitmap

## Decision tree

Think about two separate questions:

1. **Intent:** is this a new image or an edit of an existing image?
2. **Execution strategy:** is this one asset or many assets/variants?

Intent:
- If the user wants to modify an existing image while preserving parts of it, treat the request as **edit**.
- If the user provides images only as references for style, composition, mood, or subject guidance, treat the request as **generate** with references.
- If the user provides no images, treat the request as **generate**.

Edit and reference semantics:
- Input images reach `image_gen` in one of two ways:
  - `referenced_image_paths` when every target image has a local file path (workspace files, or earlier outputs under `generated_images`).
  - `num_last_images_to_include` when at least one target image exists only in the conversation, such as an image pasted into the chat. Set it to the smallest number of recent conversation images that includes every target image, up to 5. Earlier `image_gen` results count as conversation images, and the newest image comes last.
- Never provide both. If neither mechanism can include every target image, ask the user to attach the missing images again.
- If you have not seen a local image yet, inspect it with the `read` tool first so you know what you are editing.
- Omit both arguments when generating a brand-new image.
- Masks and `input_fidelity` are not available. Describe the region to change in the prompt and list the invariants explicitly.
- For edits, preserve invariants aggressively and save non-destructively by default.

Execution strategy:
- Produce many assets or variants by issuing one `image_gen` call per requested asset or variant.
- For many distinct assets, do not merge them into one prompt; distinct assets need distinct calls.

Assume the user wants a new image unless they clearly ask to change an existing one.

## Workflow
1. Decide the intent: `generate` or `edit`.
2. Decide whether the output is preview-only or meant to be consumed by the current project.
3. Decide the execution strategy: a single asset or repeated `image_gen` calls.
4. Collect inputs up front: prompt(s), exact text (verbatim), constraints/avoid list, and any input images.
5. For every input image, label its role explicitly:
   - reference image
   - edit target
   - supporting insert/style/compositing input
6. If an edit target is a local file you have not seen, inspect it with `read` first.
7. If the user asked for a photo, illustration, sprite, product image, banner, or other explicitly raster-style asset, use `image_gen` rather than substituting SVG/HTML/CSS placeholders. If the request is for an icon, logo, or UI graphic that should match existing repo-native SVG/vector/code assets, prefer editing those directly instead.
8. Augment the prompt based on specificity:
   - If the user's prompt is already specific and detailed, normalize it into a clear spec without adding creative requirements.
   - If the user's prompt is generic, add tasteful augmentation only when it materially improves output quality.
9. Leave `size` and `quality` at `auto` unless the request calls for something else (see [Size and quality](#size-and-quality)).
10. For transparent-output requests, set `transparent_background: true` and preserve the generated alpha channel.
11. Call `image_gen`.
12. Inspect the output (the tool result includes the image) and validate: subject, style, composition, text accuracy, and invariants/avoid items.
13. Iterate with a single targeted change, then re-check. To edit the latest result, pass its saved path in `referenced_image_paths` (or use `num_last_images_to_include: 1`).
14. For preview-only work, the image is already displayed; the underlying file may remain at the default `generated_images` path.
15. For project-bound work, copy the selected artifact into the workspace and update any consuming code or references. Never leave a project-referenced asset only at the default `generated_images` path.
16. For batches or multi-asset requests, persist every requested deliverable in the workspace unless the user explicitly asked to keep outputs preview-only. Discarded variants do not need to be kept unless requested.
17. Always report the final saved path(s) for any workspace-bound asset(s), plus the final prompt or prompt set, and note that `image_gen` was used.

## Transparent image requests

Set `transparent_background: true` and preserve the alpha of the result. Do not fake transparency with a white or checkerboard background. When editing an image that already has transparency, keep `transparent_background: true` unless the user asks to change it. If the backend rejects transparency, report the error instead of working around it.

## Size and quality

Codex's built-in tool always sends `size: auto` and `quality: auto`, and that remains the default here.

- Set `size` only when the user asks for a specific aspect ratio or resolution, or when the asset has fixed dimensions (a 16:9 slide, a portrait phone wallpaper, a square icon).
- Use `quality: low` for fast drafts, thumbnails, and quick iterations. Use `medium`, `high`, or `auto` for final assets, dense text, diagrams, identity-sensitive edits, or high-resolution outputs.
- Square images are typically fastest to generate. Use `1024x1024` for fast square drafts.
- If the user asks for 4K-style output, use `3840x2160` for landscape or `2160x3840` for portrait.
- With `gpt-image-2`, `size` may be `auto` or `WIDTHxHEIGHT` if all constraints hold: max edge `<= 3840px`, both edges multiples of `16px`, long-to-short ratio `<= 3:1`, total pixels between `655,360` and `8,294,400`. `image_gen` rejects invalid sizes before sending anything.
- `gpt-image-2` always uses high fidelity for image inputs.

Popular `gpt-image-2` sizes:
- `1024x1024` square
- `1536x1024` landscape
- `1024x1536` portrait
- `2048x2048` 2K square
- `2048x1152` 2K landscape
- `3840x2160` 4K landscape
- `2160x3840` 4K portrait
- `auto`

## Prompt augmentation

Reformat user prompts into a structured, production-oriented spec. Make the user's goal clearer and more actionable, but do not blindly add detail.

Treat this as prompt-shaping guidance, not a closed schema. Use only the lines that help, and add a short extra labeled line when it materially improves clarity.

### Specificity policy

Use the user's prompt specificity to decide how much augmentation is appropriate:

- If the prompt is already specific and detailed, preserve that specificity and only normalize/structure it.
- If the prompt is generic, you may add tasteful augmentation when it will materially improve the result.

Allowed augmentations:
- composition or framing hints
- polish level or intended-use hints
- practical layout guidance
- reasonable scene concreteness that supports the stated request

Not allowed augmentations:
- extra characters or objects that are not implied by the request
- brand names, slogans, palettes, or narrative beats that are not implied
- arbitrary side-specific placement unless the surrounding layout supports it

## Use-case taxonomy (exact slugs)

Classify each request into one of these buckets and keep the slug consistent across prompts and references.

Generate:
- photorealistic-natural — candid/editorial lifestyle scenes with real texture and natural lighting.
- product-mockup — product/packaging shots, catalog imagery, merch concepts.
- ui-mockup — app/web interface mockups and wireframes; specify the desired fidelity.
- infographic-diagram — diagrams/infographics with structured layout and text.
- scientific-educational — classroom explainers, scientific diagrams, and learning visuals with required labels and accuracy constraints.
- ads-marketing — campaign concepts and ad creatives with audience, brand position, scene, and exact tagline/copy.
- productivity-visual — slide, chart, workflow, and data-heavy business visuals.
- logo-brand — logo/mark exploration, vector-friendly.
- illustration-story — comics, children’s book art, narrative scenes.
- stylized-concept — style-driven concept art, 3D/stylized renders.
- historical-scene — period-accurate/world-knowledge scenes.

Edit:
- text-localization — translate/replace in-image text, preserve layout.
- identity-preserve — try-on, person-in-scene; lock face/body/pose.
- precise-object-edit — remove/replace a specific element (including interior swaps).
- lighting-weather — time-of-day/season/atmosphere changes only.
- background-extraction — transparent background / clean cutout. Set `transparent_background: true`.
- style-transfer — apply reference style while changing subject/scene.
- compositing — multi-image insert/merge with matched lighting/perspective.
- sketch-to-render — drawing/line art to photoreal render.

## Shared prompt schema

Use the following labeled spec as prompt scaffolding for the `prompt` argument:

```text
Use case: <taxonomy slug>
Asset type: <where the asset will be used>
Primary request: <user's main prompt>
Input images: <Image 1: role; Image 2: role> (optional)
Scene/backdrop: <environment>
Subject: <main subject>
Style/medium: <photo/illustration/3D/etc>
Composition/framing: <wide/close/top-down; placement>
Lighting/mood: <lighting + mood>
Color palette: <palette notes>
Materials/textures: <surface details>
Text (verbatim): "<exact text>"
Constraints: <must keep/must avoid>
Avoid: <negative constraints>
```

Notes:
- `Asset type` and `Input images` are prompt scaffolding, not tool arguments. Number input images in the order you pass them.
- `Scene/backdrop` refers to the visual setting. It is not the same as the `transparent_background` argument, which controls output transparency.
- Execution controls (`size`, `quality`, `transparent_background`) are `image_gen` arguments. Do not write them as prompt lines.

Augmentation rules:
- Keep it short.
- Add only the details needed to improve the prompt materially.
- For edits, explicitly list invariants (`change only X; keep Y unchanged`).
- If any critical detail is missing and blocks success, ask a question; otherwise proceed.

## Examples

### Generation example (hero image)
```text
Use case: product-mockup
Asset type: landing page hero
Primary request: a minimal hero image of a ceramic coffee mug
Style/medium: clean product photography
Composition/framing: wide composition with usable negative space for page copy if needed
Lighting/mood: soft studio lighting
Constraints: no logos, no text, no watermark
```

### Edit example (invariants)
```text
Use case: precise-object-edit
Asset type: product photo background replacement
Primary request: replace only the background with a warm sunset gradient
Constraints: change only the background; keep the product and its edges unchanged; no text; no watermark
```

## Prompting best practices
- Structure prompt as scene/backdrop -> subject -> details -> constraints.
- Include intended use (ad, UI mock, infographic) to set the mode and polish level.
- Use camera/composition language for photorealism.
- Only use SVG/vector stand-ins when the user explicitly asked for vector output or a non-image placeholder.
- Quote exact text and specify typography + placement.
- For tricky words, spell them letter-by-letter and require verbatim rendering.
- For multi-image inputs, reference images by index and describe how they should be used.
- For edits, repeat invariants every iteration to reduce drift.
- Iterate with single-change follow-ups.
- If the prompt is generic, add only the extra detail that will materially help.
- If the prompt is already detailed, normalize it instead of expanding it.
- For transparent images, set `transparent_background: true` and preserve the alpha.

More principles: `references/prompting.md`.
Copy/paste specs: `references/sample-prompts.md`.

## Guidance by asset type
Asset-type templates (website assets, game assets, wireframes, logo) are consolidated in `references/sample-prompts.md`.

## Reference map
- `references/prompting.md`: prompting principles (structure, specificity, invariants, iteration, execution controls).
- `references/sample-prompts.md`: copy/paste prompt recipes by use case and asset type.
