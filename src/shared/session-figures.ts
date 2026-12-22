import type { HomeDispatchInbox, SessionFigureKind } from "./home-dispatch.ts";
import { TASK_KIND_INFO } from "./task.ts";

/**
 * The session figures every headless surface shows, decided once: the session total, Needs you, the
 * live sessions by kind and the backlog. The in-prompt banner (`src/modv2/hooks/banner.ts`) and
 * `mctl status` both read this module, so the two cannot count or word them differently. Pure and
 * browser safe: no `node:` imports.
 *
 * The figures come from the inbox's optional `sessions` block and its `counts`. A daemon too old to
 * send the block gives `null`, and each surface falls back to what it showed before.
 */

/** What a row of figures can name: a session kind, or the backlog, which counts tasks and is set apart. */
export type FigureKind = SessionFigureKind | "backlog";

/**
 * Whether a kind's entry is drawn at zero. A record, so a kind the registry adds fails to compile
 * here until it is placed. The key order is the order the entries are drawn in.
 */
export const SESSION_ROW_SHOWN: Record<SessionFigureKind, "always" | "when open"> = {
  ship: "always",
  scout: "always",
  plan: "always",
  bugfix: "always",
  document: "when open",
  resident: "always",
  pipeline: "when open",
  copilot: "when open",
  chat: "when open",
  other: "when open",
};
const SESSION_ROW_ORDER = Object.keys(SESSION_ROW_SHOWN) as SessionFigureKind[];

/** The words for an entry. A resident is counted in the plural, since the loops run side by side. */
const LABEL_OVERRIDES: Partial<Record<FigureKind, string>> = {
  backlog: "backlog",
  resident: "residents",
  copilot: "copilot",
  chat: "chat",
  other: "other",
};
export const figureLabel = (kind: FigureKind): string =>
  LABEL_OVERRIDES[kind] ?? TASK_KIND_INFO[kind as keyof typeof TASK_KIND_INFO].label;

/** `1 session`, `7 sessions`: the noun that follows the total. */
export const sessionsNoun = (total: number): string => (total === 1 ? "session" : "sessions");

export interface FigureEntry {
  kind: SessionFigureKind;
  label: string;
  count: number;
}

/**
 * The entries to draw for the daemon's per-kind counts: every kind marked `always`, and the others
 * while they have sessions. A kind the daemon did not send reads as zero. The shown counts sum to the
 * total, because the daemon's kinds do and a hidden kind has none.
 */
export function sessionEntries(kinds: Readonly<Record<string, number>>): FigureEntry[] {
  const countOf = (kind: SessionFigureKind): number => kinds[kind] ?? 0;
  return SESSION_ROW_ORDER
    .filter((kind) => SESSION_ROW_SHOWN[kind] === "always" || countOf(kind) > 0)
    .map((kind) => ({ kind, label: figureLabel(kind), count: countOf(kind) }));
}

/** Tasks the person owes an answer to: waiting on them, or a run only they can move. One per task. */
export const needsYouOf = (counts: HomeDispatchInbox["counts"]): number => counts.waiting + counts.blocked;

/** Every backlog task, whether autopilot will dispatch it (`queued`) or it is shelved. Tasks, not sessions, so it is never summed with the entries. */
export const backlogOf = (counts: HomeDispatchInbox["counts"]): number => counts.queued + counts.shelved;

export interface SessionFigures {
  total: number;
  needsYou: number;
  entries: FigureEntry[];
  backlog: number;
}

/** The figures from the inbox's `sessions` block and `counts`, or null when the daemon sends no block (or no counts to read beside it). */
export function sessionFigures(sessions: HomeDispatchInbox["sessions"], counts: HomeDispatchInbox["counts"] | undefined): SessionFigures | null {
  if (!sessions || !counts) return null;
  return { total: sessions.total, needsYou: needsYouOf(counts), entries: sessionEntries(sessions.kinds), backlog: backlogOf(counts) };
}
