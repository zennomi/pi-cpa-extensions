import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { QuotaResult } from "../../lib/quota/client.ts";
import { FORCE_FLOOR_MS } from "../../lib/quota/constants.ts";
import { truncateStyled } from "../../lib/quota/footer-line.ts";
import type { FooterColor, QuotaSnapshot } from "../../lib/quota/types.ts";

export interface PanelStatus { text: string; color: FooterColor }

export function panelStatus(snapshot: QuotaSnapshot): PanelStatus {
  const statuses = [...(snapshot.statuses?.values() ?? [])];
  // A cached/no-op refresh should still report the freshness of the data itself.
  const checkedAt = Math.max(0, ...statuses.map((s) => s.checkedAt ?? 0));
  const updated = checkedAt ? `Updated ${new Date(checkedAt).toLocaleTimeString()}` : "Quota refresh pending";
  if (statuses.some((s) => s.error || s.manualResetsError)) {
    return { text: `${updated} · refresh failed / cooldown (see details)`, color: "warning" };
  }
  if (snapshot.routingPending || statuses.some((s) => s.pendingElsewhere)) {
    return { text: `${updated} · refresh pending in another session`, color: "dim" };
  }
  return { text: `${updated} · cached results allowed; r respects ${FORCE_FLOOR_MS / 1000}s / 429 cooldown`, color: "dim" };
}

/** Result of one panel load: show it, show an error line, or close (stale session/scope/cancelled). */
export type PanelLoad =
  | { kind: "ok"; result: QuotaResult }
  | { kind: "error"; message: string }
  | { kind: "close" };

export interface QuotaPanelSource {
  /** Session lifetime; aborting it closes the panel. */
  session: AbortSignal;
  /** Loads quota for this panel; `subscriber` aborts when the panel closes. */
  load(force: boolean, subscriber: AbortSignal): Promise<PanelLoad>;
  /** Called with the panel's close function when it opens, and again when it is disposed. */
  opened(close: () => void): void;
  closed(close: () => void): void;
}

/** TUI overlay: `r` hard refresh, `Esc`/`q` close, arrows/PageUp/PageDown scroll. */
export async function showQuotaPanel(ctx: ExtensionContext, source: QuotaPanelSource): Promise<void> {
  const subscriber = new AbortController();
  let cleanup = () => subscriber.abort();
  try {
    await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
      let closed = false;
      let busy = false;
      let blocks: string[] = [];
      let status: PanelStatus = { text: "Loading…", color: "dim" };
      let offset = 0;
      const pageSize = () => Math.max(1, (tui.terminal.rows || 24) - 5);
      const dispose = () => {
        closed = true;
        subscriber.abort();
        source.session.removeEventListener("abort", close);
        source.closed(close);
      };
      const close = () => {
        if (closed) return;
        dispose();
        done();
      };
      source.opened(close);
      cleanup = dispose;
      source.session.addEventListener("abort", close, { once: true });
      const refresh = async (force = false) => {
        if (closed || busy) return;
        busy = true;
        status = { text: force ? "Refreshing…" : "Loading…", color: "dim" };
        tui.requestRender();
        try {
          const outcome = await source.load(force, subscriber.signal);
          if (closed || outcome.kind === "close") { close(); return; }
          if (outcome.kind === "error") {
            status = { text: outcome.message, color: "error" };
            return;
          }
          blocks = outcome.result.blocks;
          status = panelStatus(outcome.result.snapshot);
        } finally {
          busy = false;
          if (!closed) tui.requestRender();
        }
      };
      // Let custom() install the component before asynchronous work can close it.
      queueMicrotask(() => { if (source.session.aborted) close(); else void refresh(); });
      return {
        render(width: number): string[] {
          const height = pageSize();
          offset = Math.max(0, Math.min(offset, blocks.length - height));
          const scroll = blocks.length > height ? ` · ↑↓/PgUp/PgDn scroll (${offset + 1}-${Math.min(offset + height, blocks.length)}/${blocks.length})` : "";
          return [theme.fg("accent", "Subscription quota"), ...blocks.slice(offset, offset + height),
            theme.fg(status.color, status.text), theme.fg("dim", `r refresh · esc/q close${scroll}`)]
            .map((line) => truncateStyled(line, Math.max(0, width)));
        },
        handleInput(data: string): void {
          if (closed) return;
          if (data === "q" || keybindings.matches(data, "tui.select.cancel")) { close(); return; }
          if (data === "r") { void refresh(true); return; }
          if (keybindings.matches(data, "tui.select.up")) offset--;
          else if (keybindings.matches(data, "tui.select.down")) offset++;
          else if (keybindings.matches(data, "tui.select.pageUp")) offset -= pageSize();
          else if (keybindings.matches(data, "tui.select.pageDown")) offset += pageSize();
          else return;
          tui.requestRender();
        },
        invalidate() {}, // No cached themed output.
        dispose,
      };
    }, { overlay: true, overlayOptions: { width: "95%", margin: 1 } });
  } finally {
    cleanup();
  }
}
