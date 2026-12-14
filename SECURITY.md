# Security Policy

## Supported versions

Only the latest version receives security fixes.

## Reporting a vulnerability

Open a private security advisory on GitHub (`zennomi/pi-cpa-extensions`).

Please include:

- Affected version or commit
- Impact
- Reproduction steps
- Suggested fix, if known

## Credential handling

These extensions handle powerful credentials. The rules they follow:

- **Management keys** (`CLIPROXYAPI_MANAGEMENT_KEY`, `managementKey`, the EasyCLIProxyAPI GUI key) grant access
  to every OAuth token held by a CLIProxyAPI. They are only read at runtime, never written, logged, or included
  in error messages.
- **Key scoping**: the GUI `config.toml` key is sent only to loopback proxies. A `managementKey` in
  `~/.pi/agent/cliproxyapi-quota.json` reaches a remote host only when the same file declares that host
  as `baseUrl`.
- **Client API keys** (`CLIPROXYAPI_API_KEY`, `apiKey` in `~/.pi/agent/cliproxyapi.json`) authenticate image-gen's
  `/v1/images/*` requests. They are only read at runtime, never written or logged, and redacted from proxy error
  text. The `cliproxyapi.json` key is sent only to loopback proxies or to the host that the same file declares as
  `baseUrl`.
- **No redirects**: management and `/v1` requests use `redirect: "error"`, so a key is never replayed to another
  location.
- **OAuth tokens**: web search uses CLIProxyAPI tokens read-only (local files or the Management API download) and
  never refreshes or modifies them. Quota never sees OAuth tokens: upstream usage calls go through
  `POST /v0/management/api-call`, and the proxy injects the token.
- **Generated images**: image-gen saves outputs under `~/.pi/agent/generated_images/` (or `CLIPROXYAPI_IMAGE_DIR`)
  with dirs 0700 and files 0600, never overwriting an existing file. Tool details hold paths and metadata, not
  image bytes or credentials.
- **Persisted state**: the quota cache (`~/.pi/agent/cache/cliproxyapi-quota/`, dirs 0700 / files 0600) stores
  normalized quota data and allowlisted routing metadata only, keyed by a hash of the management key.
- **Codex `auth.json`**: web search may refresh and rewrite this file after a 401 (it is the Codex CLI's own
  credential store). Keep it private.

Reach a remote Management API over HTTPS or a private tunnel (SSH, WireGuard, Tailscale), never over plain
HTTP on the public internet. Keep keys out of shell history and committed files.

## Pi package security note

Pi packages can execute code with your local user permissions. Review installed packages and avoid running
untrusted extensions.
