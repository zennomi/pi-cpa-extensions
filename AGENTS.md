# pi-cpa-extensions

Pi extensions built on CLIProxyAPI (CPA). One package, one shared CPA core, N extensions:

- `extensions/web-search/`: the `ai_web_search` tool (Codex Responses web search with an Antigravity fallback).
  See `docs/web-search.md`.
- `extensions/quota/`: `/quota`, `Ctrl+Shift+Q`, and footer quota meters. See `docs/quota.md`.
- `extensions/image-gen/`: the `image_gen` tool (Codex-compatible Images API requests to CPA `/v1/images/*`)
  and the `image-gen` skill in `skills/image-gen/`. See `docs/image-gen.md`.

## Layout conventions

- `extensions/<name>/index.ts` is a pi entry point: wiring only (events, tools, commands, UI). Register
  it in `package.json` → `pi.extensions`.
- `lib/cpa/` is the shared core. Every extension talks to CPA through it:
  - `config.ts`: `resolveCpaConnection()` / `resolveBaseUrl()` / `resolveManagementKey()` / `cpaAuthDir()`,
    `resolveCpaApiConnection()` / `resolveApiKey()` (the client key for `/v1/*`),
    `normalizeBaseUrl`, `isLoopbackUrl`, and canonical `CLIPROXYAPI_*` env with legacy `CLI_PROXY_API_*`
    aliases. Everything takes an optional `env` and is evaluated per call. Never snapshot config at import time.
  - `management.ts`: `managementGet/Post/Request`, `managementApiCall`, `listAuthFiles`,
    `downloadAuthFile`, `CpaHttpError` (`"<scope> HTTP <status>"` messages, which persisted caches match on),
    and `retryAfterMs`. `fetchImpl` defaults to `globalThis.fetch`, looked up per request (tests stub it).
    Redirects are refused.
  - `api.ts`: `cpaApiPost` for the OpenAI-compatible `/v1/*` API with the client API key. Non-2xx throws
    `CpaHttpError` (scope `"api"`) with a sanitized, key-redacted `detail`. Redirects are refused.
  - `accounts.ts`: read-only Codex/Antigravity token accounts (remote download or local auth dir, a
    5-minute cache, a reload after an upstream 401). Never refresh or write CPA tokens: CPA owns rotation.
  - `util.ts`: small helpers (`isRecord`, `firstString`, `readJson`, ...).
- `lib/<name>/` holds per-extension logic. `lib/quota/adapters/<provider>.ts` has one file per provider.
- `skills/<name>/` holds skills that an extension contributes through `resources_discover` (`skillPaths`).
  Do not also list them in `pi.skills`: they would be discovered twice. Ported third-party skills keep their
  license file and an attribution line.
- TypeScript is loaded directly by pi (no build). Imports use explicit `.ts` extensions.
  `lib/cpa`, `lib/quota` and `lib/image-gen` use only Node built-ins plus global `fetch`, and import
  `@earendil-works/*` as types only.
- Style: 2-space indent (`.editorconfig`), strict `tsc --noEmit`.

## Adding a new CPA extension

1. Create `extensions/<name>/index.ts` (default export `(pi: ExtensionAPI) => void`) and `lib/<name>/`.
2. Resolve the proxy with `resolveCpaConnection()`. Call the management API only through
   `lib/cpa/management.ts`, and call upstream provider APIs through `managementApiCall` (the proxy
   injects the OAuth token via `$TOKEN$`), so the extension never handles OAuth secrets. For the proxy's
   OpenAI-compatible API, use `resolveCpaApiConnection()` and `lib/cpa/api.ts` (the proxy picks the credential).
3. If you need a new shared capability (an endpoint, config field, or env var), add it to `lib/cpa/` with
   tests in `tests/cpa/`. Do not duplicate resolution logic inside an extension. New env vars
   use the `CLIPROXYAPI_` prefix.
4. Add the entry to `package.json` → `pi.extensions` and to `tests/entrypoints.test.mjs`. Add
   `docs/<name>.md` and a row in the README table.

## Credential discipline (important)

- Management keys, client API keys and OAuth tokens are **never written to any file in this repo**, never
  logged, and never included in error messages. Live tests pass URLs and keys through env only.
- Key scoping (see `resolveManagementKey`):
  1. env `CLIPROXYAPI_MANAGEMENT_KEY` (alias `CLI_PROXY_API_MANAGEMENT_KEY`)
  2. `~/.pi/agent/cliproxyapi-quota.json` `managementKey`. It is sent to a remote host only when the same
     JSON `baseUrl` normalizes to that host. A bare key is local-only.
  3. EasyCLIProxyAPI GUI `config.toml` `management-secret-key`, for **loopback base URLs only**
     (`isLoopbackUrl`).
- Client API key (`resolveApiKey`, for `/v1/*`): env `CLIPROXYAPI_API_KEY` → `cliproxyapi.json` `apiKey`, which
  is sent only to loopback bases or to the host that the same JSON declares as `baseUrl`.
- Base URL: env `CLIPROXYAPI_BASE_URL` (alias `CLI_PROXY_API_URL`) → `cliproxyapi-quota.json` `baseUrl` →
  `cliproxyapi.json` `baseUrl` → `http://127.0.0.1:8317`. Every value goes through `normalizeBaseUrl`
  (it strips `/v1`, `/management.html#/`, `/v0/management…`, the query and the hash, and rejects
  non-http(s) URLs and userinfo, moving on to the next source). Only one proxy is active at a time.
- Remote vs local: a non-loopback base with a scoped key is "remote". In remote mode, web search downloads
  accounts through the management API; otherwise it reads `CLIPROXYAPI_AUTH_DIR` / `~/.cli-proxy-api`.
- Persisted state (the quota cache) holds only normalized quota data and allowlisted routing metadata, never
  secrets or raw auth-file content.

## Quota rules

- Discover model → credential candidates with `GET /v0/management/auth-files/models?name=<name>` for every
  enabled OAuth credential, and OpenAI-compatible entries via `GET /v0/management/openai-compatibility`
  (404 → empty; use their configured aliases and auth-index). Never infer the routing provider from
  model-family names or pi provider labels.
- Resolve the selected credential from `X-CPA-TRACE-ID` (`timestamp-auth_index-request_id`) through
  `after_provider_response`. Store quota windows by `auth_index`, not by provider. Multiple candidates,
  missing discovery, or an unknown auth must never fall back to the first account.
- Model switches and unknown trace auth refresh local routing only (throttled to once a minute). They never
  trigger an upstream quota scan.
- `createQuotaClient` provides in-process single-flight plus a cross-process per-auth cache, with a minimum
  five-minute request spacing. Only an explicit `r` in the `/quota` overlay may bypass the spacing, with a
  shared 30-second per-auth floor. It still joins in-flight work and honors foreign fetch leases and every
  429/management cooldown. Respect `Retry-After` and exponential 429 backoff. A management HTTP 429 sets a
  proxy-level cooldown.
- Shared state lives in `${PI_AGENT_DIR || ~/.pi/agent}/cache/cliproxyapi-quota/<scope hash>/` (dirs 0700,
  files 0600). The path and the `Symbol.for("pi-cliproxyapi-quota.*")` keys are kept from the original
  package on purpose. File locks protect short disk transactions, never HTTP calls. Persist admission leases
  before HTTP. Never fetch unlocked when the lock is contended.
- Adapters: `lib/quota/adapters/<provider>.ts` normalizes each provider to `Win { label, remainingPct, resetIso }`.
  The management `api-call` body is `{ authIndex, method, url, header, body }`, where `body` must be a
  **string**. Kiro uses `POST /v0/management/quota/fetch` with `{ auth_index }`. Verified: claude,
  antigravity/gemini, kimi, codex, kiro, ch-relay. Unverified: xai (output labels it `(unverified)`).
  To verify one, compare the raw `api-call` JSON with the parser and then flip `verified: true`.

## Testing

- `npm run ci` runs typecheck, all offline tests, and `npm pack --dry-run`.
- `npm test` preloads `tests/helpers/hermetic-env.mjs`, which gives each test process a temporary
  `HOME`/`PI_AGENT_DIR`/`XDG_CONFIG_HOME`/`APPDATA` and clears every CPA/Codex/AGY env var. Tests must never
  read real credentials or hit the network. Quota tests use `createQuotaClient({ cacheDir: false })`
  or a temporary directory.
- Live quota smoke test: `npm run smoke:quota`. Do not run it while debugging a 429.
- Image-gen tests stub `fetch` and never send a real image request. A live generation spends image quota;
  run one only on purpose.

## Loading during development

Symlink the checkout: `ln -s <checkout> ~/.pi/agent/extensions/pi-cpa-extensions`, then `/reload`.
Make sure no other package also registers `ai_web_search`, `image_gen` or `/quota` (for example the old
`pi-codex-web` / `pi-cliproxyapi-quota` symlinks, or `@smoose/pi-image-gen`).

## Release

Not published to npm yet (`pi-cpa-extensions` is free on npm). To publish: bump the version, update
`CHANGELOG.md`, `git push --follow-tags`, then `npm publish`.
