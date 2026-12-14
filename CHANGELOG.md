# Changelog

This project follows semantic versioning.

## Unreleased

### Image generation

- Added the `image-gen` extension with the `image_gen` tool. It sends Codex's built-in image request (`gpt-image-2`, `background` opaque or transparent, `quality` and `size` defaulting to `auto`) to CLIProxyAPI `/v1/images/generations`, or to `/v1/images/edits` with up to 5 input images from local paths (`referenced_image_paths`) or the conversation (`num_last_images_to_include`). The proxy routes it directly to ChatGPT's `codex/images/*` endpoints. The optional `size` and `quality` arguments are validated against the `gpt-image-2` limits before sending.
- Images are saved to `~/.pi/agent/generated_images/<session>/<call>.<ext>` (0600 files, never overwritten), returned inline to the model and the TUI, and described in `details` and `structuredContent` without image bytes. Errors map to safe, actionable messages, and requests are not retried.
- Added the `image-gen` skill, a port of the Codex `imagegen` system skill (Apache-2.0) for built-in mode only. The extension contributes it through `resources_discover`.
- Added `CLIPROXYAPI_API_KEY`, `CLIPROXYAPI_IMAGE_MODEL` and `CLIPROXYAPI_IMAGE_DIR`. The client API key falls back to `apiKey` in `~/.pi/agent/cliproxyapi.json`, which is scoped to loopback proxies or that file's own `baseUrl`.
- Shared core: `lib/cpa/api.ts` (`cpaApiPost`, the `api` error scope with a redacted `detail`) and `resolveApiKey` / `resolveCpaApiConnection` in `lib/cpa/config.ts`.

### pi-cpa-extensions (package rename and quota merge)

- **BREAKING**: Renamed the package from `pi-codex-web` to `pi-cpa-extensions` (repository `zennomi/pi-cpa-extensions`). It now ships two extensions: `extensions/web-search` (`ai_web_search`) and `extensions/quota` (`/quota`, `Ctrl+Shift+Q`, footer meters).
- Added the quota extension, imported from `pi-cliproxyapi-quota` 0.2.7 and split into `lib/quota/*` modules (one adapter per provider). Behavior, command and shortcut names, the cache directory (`~/.pi/agent/cache/cliproxyapi-quota/`) and 429 cooldown state are unchanged.
- Added the shared CPA core `lib/cpa/` (connection resolver, management API client, token accounts) used by every extension.
- Canonical env names are now `CLIPROXYAPI_BASE_URL`, `CLIPROXYAPI_MANAGEMENT_KEY` and `CLIPROXYAPI_AUTH_DIR`. The legacy `CLI_PROXY_API_URL`, `CLI_PROXY_API_MANAGEMENT_KEY` and `CLI_PROXY_API_AUTH_DIR` still work as aliases (the canonical name wins), now for quota as well.
- **Behavior change (web search)**: remote account loading follows the shared resolver. A non-loopback base URL with a management key scoped to it (from env, or `baseUrl` + `managementKey` in `~/.pi/agent/cliproxyapi-quota.json`) loads accounts through the Management API. A loopback URL, even with a key, reads the local auth directory. An invalid URL now falls through to the next source instead of failing.
- **Behavior change (quota)**: management requests refuse HTTP redirects, and invalid JSON from the management API reports `invalid JSON response`.
- Removed the leftovers of the `pi-extension-template` scaffold (example extensions, scaffold CLI, template docs, scripts and workflows) and the unused `@earendil-works/pi-ai` / `pi-agent-core` peer dependencies.

### Web search

- **BREAKING**: Renamed `search_query` to `ai_web_search` and removed the `open` and `find_in_page` tools.
- Prioritized active accounts from `~/.cli-proxy-api/` (configurable via `CLI_PROXY_API_AUTH_DIR`) with sequential failover on HTTP 401/403/429 before falling back to `~/.codex/auth.json` or Antigravity env vars.
- Added remote CLIProxyAPI support: set `CLI_PROXY_API_URL` and `CLI_PROXY_API_MANAGEMENT_KEY` to load Codex/Antigravity accounts through the Management API instead of the local directory (5-minute in-memory cache, one re-download and retry on upstream HTTP 401).
- Returned all non-empty structured output sections from Codex Responses web search (summary text, citations, search actions, all consulted sources via `web_search_call.action.sources`, reasoning summary, other outputs, and metadata).
- Added Antigravity grounded web search as an automatic fallback provider for `ai_web_search` when Codex fails for any reason other than caller cancellation; `queries`, `domains`, and `recency` are folded into the Antigravity prompt and the output reports `provider=codex|antigravity` in `Meta`.
- **BREAKING**: There is no separate `agy_search_web` tool; Antigravity is reachable only through the `ai_web_search` fallback.

## [0.1.0] - 2026-10-23

### Added

- `search_query`, `open`, and `find_in_page` Pi tools backed by Codex's native Responses API `web_search` tool.
- ChatGPT `auth.json` loading, OAuth refresh, streamed SSE parsing, citations, and API-key authentication.
