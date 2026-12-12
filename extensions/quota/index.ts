/**
 * Subscription quota for every OAuth provider CLIProxyAPI holds, inside pi:
 *  - /quota (and Ctrl+Shift+Q, which also works while streaming): TUI overlay with every account's
 *    windows, manual resets and reset countdowns; notification output in non-TUI modes.
 *  - Footer meters for the current model's credential, resolved from the live model registry and
 *    `X-CPA-TRACE-ID`, refreshed every 5 minutes subject to shared cache/cooldown.
 *
 * Data path mirrors the EasyCLIProxyAPI panel: `POST /v0/management/api-call` proxies each provider's
 * usage endpoint with the stored OAuth credential. The connection comes from lib/cpa/config.ts.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isLoopbackUrl, resolveBaseUrl, resolveCpaConnection } from "../../lib/cpa/config.ts";
import { httpErrorMessage } from "../../lib/cpa/management.ts";
import { defaultQuotaClient, NO_CREDENTIALS, NO_MANAGEMENT_KEY, type QuotaClient } from "../../lib/quota/client.ts";
import { QUOTA_TTL_MS, SHARED_POLL_MS } from "../../lib/quota/constants.ts";
import { installFooterLine, type FooterLine } from "../../lib/quota/footer-line.ts";
import { quotaFooter } from "../../lib/quota/render.ts";
import { authIndexFromHeaders, isProxyModel } from "../../lib/quota/routing.ts";
import { scopeId } from "../../lib/quota/store.ts";
import type { ProxyModel, QuotaSnapshot } from "../../lib/quota/types.ts";
import { showQuotaPanel } from "./panel.ts";

/** The active proxy and the key scoped to it; the key is always resolved against this same base. */
function resolveProxy(): { base: string; key: string | undefined } {
  const { baseUrl, managementKey } = resolveCpaConnection();
  return { base: baseUrl, key: managementKey };
}

function isPrimaryUiSession(ctx: ExtensionContext): boolean {
  return ctx.hasUI && ctx.mode === "tui";
}

export default function (pi: ExtensionAPI, client: QuotaClient = defaultQuotaClient): void {
  const QUOTA_KEY = "cliproxy-quota";
  let footerTimer: ReturnType<typeof setTimeout> | undefined;
  let timerGeneration = 0;
  let lifecycle = new AbortController();
  let background = new AbortController();
  let connectionLifetime = new AbortController();
  let active = false;
  let activeCtx: ExtensionContext | undefined;
  let connectionScope: string | undefined;
  let snapshotScope: string | undefined;
  let routingRevision = 0;
  let snapshot: QuotaSnapshot | undefined;
  let selectedAuthIndex: string | null = null;
  let lastTracedAuthIndex: string | null = null;
  let requestRun: { revision: number; modelKey: string; scope: string } | undefined;
  let pendingRequest: typeof requestRun;
  let footerLine: FooterLine | undefined;
  let statusShown = false;
  let closePanel: (() => void) | undefined;

  const modelKey = (model: ProxyModel | undefined) => JSON.stringify([model?.provider, model?.id, model?.baseUrl]);
  const currentScope = () => {
    const { base, key } = resolveProxy();
    return scopeId(base, key ?? "");
  };

  function clearTraceHistory(): void {
    selectedAuthIndex = null;
    lastTracedAuthIndex = null;
  }

  function connection(): { base: string; key: string; scope: string } {
    const { base, key } = resolveProxy();
    if (!key) throw new Error(NO_MANAGEMENT_KEY);
    const scope = scopeId(base, key);
    if (connectionScope !== scope) {
      background.abort();
      connectionLifetime.abort();
      background = new AbortController();
      connectionLifetime = new AbortController();
      connectionScope = scope;
      snapshot = undefined;
      clearTraceHistory();
    }
    return { base, key, scope };
  }

  function showFooter(ctx: ExtensionContext, lines: string[] | undefined): void {
    if (footerLine?.set(lines)) {
      if (statusShown) ctx.ui.setStatus(QUOTA_KEY, undefined);
      statusShown = false;
      return;
    }
    // Fallback: shared extension status line (no built-in footer to extend).
    footerLine = undefined;
    ctx.ui.setStatus(QUOTA_KEY, lines?.join(" │ "));
    statusShown = lines !== undefined;
  }

  function updateFooter(ctx: ExtensionContext): void {
    if (!isPrimaryUiSession(ctx)) return;
    if (!isProxyModel(ctx.model, resolveBaseUrl())) {
      showFooter(ctx, undefined);
      return;
    }
    const footer = snapshot && snapshotScope === currentScope()
      ? quotaFooter(snapshot, ctx.model, selectedAuthIndex, Date.now(), ctx.ui.theme, lastTracedAuthIndex)
      : "routing unavailable";
    showFooter(ctx, footer.split("\n").map((line) => ctx.ui.theme.fg("dim", line)));
  }

  async function refreshRouting(ctx: ExtensionContext, refresh = false): Promise<void> {
    if (!active || !isPrimaryUiSession(ctx) || !isProxyModel(ctx.model, resolveBaseUrl())) return;
    const session = lifecycle;
    let signal: AbortSignal | undefined;
    try {
      const { base, key, scope } = connection();
      signal = AbortSignal.any([session.signal, background.signal, connectionLifetime.signal]);
      // Missing auth traces only refresh the LOCAL registry, coalesced/throttled by the client.
      const routes = await client.routing(base, key, signal, refresh);
      signal.throwIfAborted();
      publishSnapshot(ctx, session, scope, () => client.snapshot(base, key, routes));
    } catch {
      if (!signal?.aborted && session === lifecycle && active) updateFooter(activeCtx ?? ctx);
    }
  }

  function publishSnapshot(ctx: ExtensionContext, session: AbortController, scope: string, readSnapshot: () => QuotaSnapshot): boolean {
    if (!active || session !== lifecycle || scope !== currentScope()) return false;
    snapshot = readSnapshot();
    snapshotScope = scope;
    // Quota is account-scoped; render using the latest selected model, not the caller's old one.
    updateFooter(activeCtx ?? ctx);
    return true;
  }

  function quotaError(ctx: ExtensionContext, err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === NO_CREDENTIALS) {
      snapshot = undefined;
      clearTraceHistory();
      updateFooter(activeCtx ?? ctx);
      return "No usable OAuth credential found (claude / codex / antigravity / gemini / kimi / xai / kiro).";
    }
    if (!snapshot) updateFooter(activeCtx ?? ctx);
    if (msg === NO_MANAGEMENT_KEY) {
      const base = resolveBaseUrl();
      return isLoopbackUrl(base)
        ? 'Management key not found. Set CLIPROXYAPI_MANAGEMENT_KEY or configure ~/.pi/agent/cliproxyapi-quota.json / EasyCLIProxyAPI.'
        : `Management key not found for remote proxy ${base}. Local keys are never sent to remote hosts; set CLIPROXYAPI_MANAGEMENT_KEY, or "baseUrl" + "managementKey" together in ~/.pi/agent/cliproxyapi-quota.json.`;
    }
    if (msg === httpErrorMessage("management", 401) || msg === httpErrorMessage("management", 403)) {
      return `Failed to fetch quota: ${msg} — check the management key (remote proxies also need remote-management.allow-remote: true).`;
    }
    return `Failed to fetch quota: ${msg}`;
  }

  async function openQuotaPanel(ctx: ExtensionContext): Promise<void> {
    if (closePanel) return; // Do not stack another panel on a repeated shortcut.
    const session = lifecycle;
    await showQuotaPanel(ctx, {
      session: session.signal,
      opened: (close) => { closePanel = close; },
      closed: (close) => { if (closePanel === close) closePanel = undefined; },
      async load(force, subscriber) {
        let signal: AbortSignal | undefined;
        try {
          const { base, key, scope } = connection();
          signal = AbortSignal.any([subscriber, session.signal, connectionLifetime.signal]);
          const result = await client.collect(base, key, Date.now(), signal, { force });
          signal.throwIfAborted();
          if (subscriber.aborted || !publishSnapshot(ctx, session, scope, () => result.snapshot)) return { kind: "close" };
          return { kind: "ok", result };
        } catch (err) {
          if (subscriber.aborted || signal?.aborted || session !== lifecycle || !active) return { kind: "close" };
          return { kind: "error", message: quotaError(ctx, err) };
        }
      },
    });
  }

  async function runQuota(ctx: ExtensionContext, silent = false): Promise<void> {
    if (!active || (silent && !isProxyModel(ctx.model, resolveBaseUrl()))) return;
    if (!silent && isPrimaryUiSession(ctx) && typeof ctx.ui.custom === "function") return openQuotaPanel(ctx);
    const session = lifecycle;
    let signal: AbortSignal | undefined;
    if (!silent) ctx.ui.notify("Fetching quota (up to 5-minute cache)…", "info");
    try {
      const { base, key, scope } = connection();
      signal = AbortSignal.any(silent ? [session.signal, background.signal, connectionLifetime.signal] : [session.signal, connectionLifetime.signal]);
      const result = await client.collect(base, key, Date.now(), signal);
      signal.throwIfAborted();
      if (!publishSnapshot(ctx, session, scope, () => result.snapshot)) return;
      if (!silent) ctx.ui.notify(`Subscription quota\n${result.blocks.join("\n")}`, "info");
    } catch (err) {
      if (signal?.aborted || session !== lifecycle || !active) return;
      const message = quotaError(ctx, err);
      if (!silent) ctx.ui.notify(message, (err as Error).message === NO_CREDENTIALS ? "warning" : "error");
    }
  }

  function clearTimer(): void {
    if (footerTimer !== undefined) clearTimeout(footerTimer);
    footerTimer = undefined;
    timerGeneration++;
  }

  function nextPollDelay(): number {
    const now = Date.now();
    const future = [...(snapshot?.statuses?.values() ?? [])]
      .flatMap((s) => s.pendingElsewhere ? [SHARED_POLL_MS] : s.nextFetchAt && s.nextFetchAt > now ? [s.nextFetchAt - now] : []);
    return Math.max(1000, Math.min(snapshot?.routingPending ? SHARED_POLL_MS : QUOTA_TTL_MS, ...future));
  }

  function schedule(ctx: ExtensionContext, initialQuota: boolean): void {
    clearTimer();
    activeCtx = ctx;
    updateFooter(ctx);
    if (!isPrimaryUiSession(ctx) || !isProxyModel(ctx.model, resolveBaseUrl())) {
      background.abort();
      return;
    }
    if (background.signal.aborted) background = new AbortController();
    const generation = timerGeneration;
    const arm = () => {
      if (!active || generation !== timerGeneration || background.signal.aborted) return;
      footerTimer = setTimeout(() => void poll(), nextPollDelay());
      footerTimer.unref();
    };
    const poll = async () => {
      if (activeCtx) await runQuota(activeCtx, true);
      arm();
    };
    if (initialQuota) void poll();
    else {
      void refreshRouting(ctx); // Model switches never fetch upstream quota.
      arm();
    }
  }

  function resetSession(): void {
    clearTimer();
    lifecycle.abort();
    background.abort();
    connectionLifetime.abort();
    lifecycle = new AbortController();
    background = new AbortController();
    connectionLifetime = new AbortController();
    routingRevision++;
    requestRun = undefined;
    pendingRequest = undefined;
    clearTraceHistory();
    snapshot = undefined;
    snapshotScope = undefined;
  }

  pi.on("model_select", (_e, ctx) => {
    if (!active) return;
    routingRevision++;
    clearTraceHistory();
    pendingRequest = undefined;
    schedule(ctx, false);
  });
  pi.on("session_start", (_e, ctx) => {
    resetSession();
    active = true;
    footerLine?.dispose();
    footerLine = undefined;
    if (isPrimaryUiSession(ctx)) {
      try {
        footerLine = installFooterLine(ctx.ui);
      } catch {
        footerLine = undefined; // Fall back to setStatus.
      }
    }
    schedule(ctx, true);
  });
  pi.on("session_shutdown", (_e, ctx) => {
    active = false;
    resetSession();
    activeCtx = undefined;
    footerLine?.dispose();
    footerLine = undefined;
    statusShown = false;
    if (isPrimaryUiSession(ctx)) ctx.ui.setStatus(QUOTA_KEY, undefined);
  });

  pi.on("before_agent_start", (_e, ctx) => {
    requestRun = { revision: routingRevision, modelKey: modelKey(ctx.model), scope: currentScope() };
  });
  pi.on("agent_settled", () => {
    requestRun = undefined;
    pendingRequest = undefined;
  });
  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload;
    const outgoingModel = payload && typeof payload === "object" && "model" in payload && typeof payload.model === "string"
      ? payload.model : undefined;
    pendingRequest = active && requestRun?.revision === routingRevision && requestRun.modelKey === modelKey(ctx.model) &&
      requestRun.scope === currentScope() && (!outgoingModel || outgoingModel === ctx.model?.id) && isProxyModel(ctx.model, resolveBaseUrl())
      ? { ...requestRun } : undefined;
    // Ignore unbound idle warming and requests prepared by a model-switched run.
    if (!pendingRequest) return;
    selectedAuthIndex = null;
    updateFooter(ctx);
  });
  pi.on("after_provider_response", (event, ctx) => {
    if (!active || !pendingRequest || pendingRequest.revision !== routingRevision || pendingRequest.modelKey !== modelKey(ctx.model) ||
      pendingRequest.scope !== currentScope() || !isProxyModel(ctx.model, resolveBaseUrl())) return;
    selectedAuthIndex = event.status >= 200 && event.status < 300 ? authIndexFromHeaders(event.headers) : null;
    if (selectedAuthIndex) lastTracedAuthIndex = selectedAuthIndex;
    updateFooter(ctx);
    if (selectedAuthIndex && !snapshot?.routes.some((r) => r.credential.auth_index === selectedAuthIndex)) void refreshRouting(ctx, true);
  });

  pi.registerShortcut("ctrl+shift+q", {
    description: "Show subscription quota (all OAuth providers)", handler: (ctx) => runQuota(ctx),
  });
  pi.registerCommand("quota", {
    description: "Show subscription quota for all OAuth providers (via CLIProxyAPI)",
    handler: async (_args, ctx) => runQuota(ctx),
  });
}
