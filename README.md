# pi-cpa-extensions

[Pi](https://pi.dev) extensions for people who route their AI subscriptions through
[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) (CPA) or
[EasyCLIProxyAPI](https://github.com/router-for-me/EasyCLIProxyAPI). Every extension shares one CPA
connection (local or remote) and one management-API client.

| Extension | Adds | Docs |
| --- | --- | --- |
| **web-search** | `ai_web_search` tool. Codex Responses API web search, with Antigravity grounded search as fallback, using the Codex/Antigravity accounts CPA holds. | [docs/web-search.md](docs/web-search.md) |
| **image-gen** | `image_gen` tool plus the `image-gen` skill. It generates and edits images with `gpt-image-2` through CPA's `/v1/images/*` endpoints, sending the same request as Codex's built-in image tool, using the Codex accounts CPA holds. | [docs/image-gen.md](docs/image-gen.md) |
| **quota** | `/quota` overlay, `Ctrl+Shift+Q`, and footer meters showing subscription quota for every OAuth account CPA holds (Claude, Antigravity/Gemini, Codex, Kimi, Kiro, xAI, ch-relay). | [docs/quota.md](docs/quota.md) |

## Install

The package is not published on npm yet. Install from git or a local checkout:

```bash
pi install git:github.com/zennomi/pi-cpa-extensions
# or try a checkout once:
pi -e /path/to/pi-cpa-extensions
# or symlink a checkout for hot reload with /reload:
ln -s /path/to/pi-cpa-extensions ~/.pi/agent/extensions/pi-cpa-extensions
```

All extensions load by default. With `pi config` (or a `packages[].extensions` filter in
`settings.json`) you can enable or disable each one on its own. The `image-gen` skill comes with the
image-gen extension and is loaded only while that extension is enabled.

If you also use `@smoose/pi-image-gen`, disable its extension: it registers a tool with the same
`image_gen` name.

Migrating from `pi-codex-web` / `pi-cliproxyapi-quota`: remove the old package or symlink first.
Otherwise `ai_web_search`, `/quota` and the shortcut register twice. Existing config keeps working
(see the legacy aliases below), and so does the quota cache, cooldowns included.

## Shared CPA connection

All extensions resolve the proxy **per call**, in this order. Env changes and config edits apply on
the next use.

**Base URL**: the first valid value wins (invalid values fall through to the next source):

1. env `CLIPROXYAPI_BASE_URL` (legacy alias: `CLI_PROXY_API_URL`)
2. `~/.pi/agent/cliproxyapi-quota.json` → `baseUrl`
3. `~/.pi/agent/cliproxyapi.json` → `baseUrl` (shared with `@router-for-me/pi-cliproxyapi-provider`)
4. `http://127.0.0.1:8317`

Any pasted form is normalized: the origin, the API URL (`…/v1`), the management page
(`…/management.html#/`), or `…/v0/management`. Reverse-proxy sub-paths are kept. URLs with
credentials (`user:pass@`) are rejected.

**Management key**: scoped to the resolved base URL:

1. env `CLIPROXYAPI_MANAGEMENT_KEY` (legacy alias: `CLI_PROXY_API_MANAGEMENT_KEY`)
2. `~/.pi/agent/cliproxyapi-quota.json` → `managementKey`. For a remote base, this key is used only
   when the same file also sets that `baseUrl`. A bare key counts as a local-only override.
3. EasyCLIProxyAPI GUI `config.toml` (`management-secret-key`), and **only for loopback** base URLs.
   This key never leaves the machine. Its location depends on the OS:
   macOS `~/Library/Application Support/com.cpa.gui/config.toml`,
   Linux `$XDG_CONFIG_HOME/com.cpa.gui/config.toml`, Windows `%APPDATA%\com.cpa.gui\config.toml`.

When both a canonical `CLIPROXYAPI_*` name and its legacy alias are set, the canonical one wins.

**Client API key** (image-gen only, for the OpenAI-compatible `/v1/*` endpoints):

1. env `CLIPROXYAPI_API_KEY` (the same name `@router-for-me/pi-cliproxyapi-provider` uses)
2. `~/.pi/agent/cliproxyapi.json` → `apiKey`. It is sent only to loopback base URLs, or to the host that the same
   file declares as its `baseUrl`.

| Variable | Default | Used by |
| --- | --- | --- |
| `CLIPROXYAPI_BASE_URL` / `CLI_PROXY_API_URL` | see above | all |
| `CLIPROXYAPI_MANAGEMENT_KEY` / `CLI_PROXY_API_MANAGEMENT_KEY` | see above | all |
| `CLIPROXYAPI_AUTH_DIR` / `CLI_PROXY_API_AUTH_DIR` | `~/.cli-proxy-api` (`""` disables) | web-search (local accounts) |
| `CLIPROXYAPI_API_KEY` | `apiKey` in `~/.pi/agent/cliproxyapi.json` (scoped, see below) | image-gen (`/v1/*` client key) |
| `CLIPROXYAPI_IMAGE_MODEL` | `gpt-image-2` | image-gen |
| `CLIPROXYAPI_IMAGE_DIR` | `~/.pi/agent/generated_images` | image-gen |
| `PI_AGENT_DIR` | `~/.pi/agent` | config files, quota cache |

### Local vs remote

- **Local proxy** (loopback base URL, the default): quota calls the local management API. Web search
  reads OAuth accounts straight from the auth directory (`~/.cli-proxy-api`).
- **Remote proxy** (non-loopback base URL with a key scoped to it): quota calls the remote
  management API. Web search downloads accounts through `GET /v0/management/auth-files` instead
  of reading the local directory.

To use a remote proxy, set both values in `~/.pi/agent/cliproxyapi-quota.json` (keep it `chmod 600`),
or export the two env vars:

```json
{ "baseUrl": "https://cpa.example.com", "managementKey": "mgt_…" }
```

The server must allow remote management (`remote-management.allow-remote: true`). A
`management HTTP 401/403` error means the key is wrong or remote management is disabled.

## Layout

```
extensions/<name>/index.ts   pi entry points (wiring only)
lib/cpa/                     shared core: config.ts (connection), management.ts (API client),
                             accounts.ts (Codex/Antigravity token accounts), api.ts (/v1 client), util.ts
lib/<name>/                  per-extension logic
skills/<name>/               skills contributed by an extension through resources_discover
tests/                       offline tests (hermetic home via tests/helpers/hermetic-env.mjs)
scripts/quota-smoke.mjs      live quota smoke test (npm run smoke:quota)
```

See [AGENTS.md](AGENTS.md) for conventions and how to add a new CPA extension.

## Development

```bash
npm install
npm run ci        # typecheck + offline tests + npm pack --dry-run
```

Tests never touch real credentials, `~/.pi/agent`, or the network. Each test process runs with a
temporary `HOME`/`PI_AGENT_DIR`, and all CPA env vars are cleared.

## Security

See [SECURITY.md](SECURITY.md). In short, management keys, client API keys and OAuth tokens are only read
at runtime and never written. Local keys are never sent to remote hosts, and management requests refuse
redirects.

## Credits

The quota extension started as [pi-cliproxyapi-quota](https://github.com/songhuiming2007-coder/pi-cliproxyapi-quota)
by Song Huiming (MIT).

The `image-gen` skill is adapted from the OpenAI Codex `imagegen` system skill (Apache-2.0, see
`skills/image-gen/LICENSE.txt`).

## License

MIT
