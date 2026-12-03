import type { HomeDispatchInbox, HomeDispatchInboxItem } from "@shared/home-dispatch.ts";

/**
 * The pane's colour model. A span carries a semantic role, never a colour, and `roleStyle` is the
 * one place a role becomes an engine theme key (spec 7.22). No hex value appears anywhere in the
 * mod, so a person's theme decides what warning, error and the rest look like.
 *
 * Colour is never the only carrier of meaning: every state also has a glyph (`STATE_GLYPH`), so
 * the pane reads the same on a monochrome terminal.
 */
export type PaneRole = "plain" | "strong" | "waiting" | "blocked" | "running" | "ready" | "workflow" | "meta";

export interface PaneSpan {
  text: string;
  role: PaneRole;
}

/** The engine theme keys the pane may name. */
export type ThemeKey = "warning" | "error" | "claude" | "success" | "suggestion";

export interface RoleStyle {
  color?: ThemeKey;
  dimColor?: true;
  bold?: true;
}

const ROLE_STYLE: Readonly<Record<PaneRole, RoleStyle>> = {
  plain: {},
  strong: { bold: true },
  waiting: { color: "warning" },
  blocked: { color: "error" },
  running: { color: "claude" },
  ready: { color: "success" },
  workflow: { color: "suggestion" },
  meta: { dimColor: true },
};

export function roleStyle(role: PaneRole): RoleStyle {
  return ROLE_STYLE[role];
}

/** A state's glyph and role. The glyph alone carries the meaning; the role only adds colour. */
export const STATE_GLYPH = {
  waiting: { glyph: "▲", role: "waiting" },
  blocked: { glyph: "✗", role: "blocked" },
  failed: { glyph: "✗", role: "blocked" },
  running: { glyph: "●", role: "running" },
  ready: { glyph: "✓", role: "ready" },
  queued: { glyph: "◌", role: "meta" },
  shelved: { glyph: "◌", role: "meta" },
} as const satisfies Record<HomeDispatchInboxItem["state"], { glyph: string; role: PaneRole }>;

export const span = (text: string, role: PaneRole = "plain"): PaneSpan => ({ text, role });

export const spansText = (spans: readonly PaneSpan[]): string => spans.map((s) => s.text).join("");

/**
 * The glance layer's worst state (spec 7.12): blocked beats waiting beats running. `null` when
 * nothing needs the person and nothing runs. The band shows only while something waits or is
 * blocked, but the rule is total so a view can ask it of any inbox.
 */
export type WorstState = "blocked" | "waiting" | "running";

export function worstState(inbox: Pick<HomeDispatchInbox, "items" | "needsYou" | "counts">): WorstState | null {
  const ids = new Set(inbox.needsYou);
  const needing = inbox.items.filter((item) => ids.has(item.taskId));
  if (needing.some((item) => item.state === "blocked")) return "blocked";
  if (needing.length > 0) return "waiting";
  return (inbox.counts.running ?? 0) > 0 ? "running" : null;
}
