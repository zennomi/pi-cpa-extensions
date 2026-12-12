/** Renders quota lines directly below pi's built-in footer without replacing it. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

interface LineComponent {
  render(width: number): string[];
  invalidate?(): void;
}

/** Marks our wrapper so a re-install reuses the built-in footer it wraps. */
const WRAPPED_FOOTER = Symbol.for("pi-cliproxyapi-quota.wrapped-footer");
const ANSI_SEQUENCE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y;

/** Truncate an ANSI-styled single line to `width` visible cells (one cell per code point). */
export function truncateStyled(text: string, width: number): string {
  const tokens: Array<{ ansi: boolean; text: string }> = [];
  let visible = 0;
  for (let i = 0; i < text.length;) {
    ANSI_SEQUENCE.lastIndex = i;
    const match = ANSI_SEQUENCE.exec(text);
    if (match) {
      tokens.push({ ansi: true, text: match[0] });
      i += match[0].length;
      continue;
    }
    const ch = String.fromCodePoint(text.codePointAt(i) as number);
    tokens.push({ ansi: false, text: ch });
    visible++;
    i += ch.length;
  }
  if (visible <= width) return text;
  if (width <= 0) return "";
  let out = "";
  let used = 0;
  for (const token of tokens) {
    if (token.ansi) out += token.text;
    else if (used < width - 1) {
      out += token.text;
      used++;
    }
  }
  return `${out}\x1b[0m…`;
}

/** Locate pi's built-in footer component (duck-typed; pi does not expose it to extensions). */
function findBuiltinFooter(tui: unknown): LineComponent | undefined {
  const children = (tui as { children?: unknown })?.children;
  if (!Array.isArray(children)) return undefined;
  for (let i = children.length - 1; i >= 0; i--) {
    const kids = (children[i] as { children?: unknown })?.children;
    if (!Array.isArray(kids) || kids.length !== 1) continue;
    const child = kids[0] as Record<string | symbol, unknown>;
    if (child?.[WRAPPED_FOOTER]) return child[WRAPPED_FOOTER] as LineComponent;
    if (typeof child?.render === "function" && typeof child.setAutoCompactEnabled === "function" && typeof child.setSession === "function") {
      return child as unknown as LineComponent;
    }
  }
  return undefined;
}

export interface FooterLine {
  /** Show/hide the quota lines. Returns false once the footer was replaced by someone else. */
  set(lines: string[] | undefined): boolean;
  dispose(): void;
}

/**
 * Keep pi's default footer untouched and render the quota as its own line directly below the
 * default pwd/stats lines (above other extensions' status line). Returns undefined when the
 * built-in footer cannot be found (e.g. another extension already replaced it).
 */
export function installFooterLine(ui: ExtensionContext["ui"]): FooterLine | undefined {
  if (typeof ui.setFooter !== "function" || typeof ui.setWidget !== "function") return undefined;
  let tui: { requestRender?(): void } | undefined;
  const probe = "cliproxy-quota-probe";
  try {
    ui.setWidget(probe, (t) => {
      tui = t;
      return { render: () => [], invalidate() {} };
    }, { placement: "belowEditor" });
  } finally {
    ui.setWidget(probe, undefined);
  }
  const builtin = findBuiltinFooter(tui);
  if (!builtin) return undefined;
  let quotaLines: string[] | undefined;
  let installed = true;
  ui.setFooter((t) => {
    tui = t;
    return {
      [WRAPPED_FOOTER]: builtin,
      render(width: number): string[] {
        const lines = builtin.render(width);
        if (!quotaLines) return lines;
        // Built-in footer: [pwd, stats, ...extension statuses]; quota goes right after stats.
        const at = Math.min(2, lines.length);
        return [...lines.slice(0, at), ...quotaLines.map((line) => truncateStyled(line, width)), ...lines.slice(at)];
      },
      invalidate() {
        builtin.invalidate?.();
      },
      dispose() {
        installed = false; // Replaced by another footer or restored by pi.
      },
    };
  });
  return {
    set(lines) {
      if (!installed) return false;
      if (lines?.length !== quotaLines?.length || lines?.some((line, i) => line !== quotaLines?.[i])) {
        quotaLines = lines;
        tui?.requestRender?.();
      }
      return true;
    },
    dispose() {
      if (installed) ui.setFooter(undefined);
      installed = false;
    },
  };
}
