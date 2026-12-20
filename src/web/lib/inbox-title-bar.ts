import type { Session } from "@shared/types.ts";
import {
  blockedDrawingOf,
  boardColumnCount,
  INBOX_CATEGORY_OF_KIND,
  orderBoard,
  type AttentionFold,
  type AttentionItem,
  type BoardOrderInputs,
  type InboxCategory,
  type InboxFigures,
  type SessionAsks,
} from "@shared/inbox/index.ts";

/**
 * The `inbox-title-bar` flag's title bar, as pure functions: what the Inbox mark draws and
 * says, what the `need you` and `working` bubbles count, and the Needs you header's ask dots.
 * The components draw these; this module decides every number and word, so a test can pin them
 * without a DOM.
 */

/** The figures the mark draws: `inboxFigures` without its per-session shares. */
export type InboxMarkFigures = Pick<InboxFigures, "asks" | "blocking" | "stillWorking" | "unreadReports" | "snoozed">;

/** The largest figure a badge prints as is. Above it the badge reads `99+`. */
export const INBOX_BADGE_CAP = 99;

/** A badge's text: hidden (null) at zero, the figure up to the cap, `99+` above it. */
export function inboxBadgeText(n: number): string | null {
  if (n <= 0) return null;
  return n > INBOX_BADGE_CAP ? `${INBOX_BADGE_CAP}+` : String(n);
}

/**
 * The ring's two arcs as fractions of the whole ring, from 12 o'clock clockwise: amber for the
 * blocking asks, then blue for the questions whose agent is still working. Together they fill the
 * ring; with nothing to answer both are 0 and the ring is all track.
 */
export function inboxRingArcs(blocking: number, stillWorking: number): { amber: number; blue: number } {
  const total = Math.max(0, blocking) + Math.max(0, stillWorking);
  if (total === 0) return { amber: 0, blue: 0 };
  return { amber: Math.max(0, blocking) / total, blue: Math.max(0, stillWorking) / total };
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * What a held mark says: the dismissals, or under the preview the snoozes, cannot be read yet, so
 * the inbox holds what it would hide. Both reads are named, since either one can be the cause.
 */
export const INBOX_HELD_PHRASE = "held until your dismissals and snoozes can be read";

/**
 * The mark's accessible name. It carries everything the ring and badges draw, which are
 * `aria-hidden`: the full total (never `99+`), the blocking and still-working split, the items
 * to read (or unread reports when `focusedInbox` is off) and the snoozed asks. The total is
 * always spelled `N to answer`, at zero too, so a reader of the name can compare it with the
 * Inbox's To answer tab.
 */
export function inboxMarkName(
  figures: InboxMarkFigures,
  held: boolean,
  replyFailures = 0,
  options: { focusedInbox?: boolean } = {},
): string {
  const parts = ["Inbox"];
  if (held) parts.push(INBOX_HELD_PHRASE);
  parts.push(`${figures.asks} to answer`);
  if (figures.asks > 0) parts.push(`${figures.blocking} blocking`, `${figures.stillWorking} still working`);
  if (figures.unreadReports > 0) {
    parts.push(
      options.focusedInbox
        ? plural(figures.unreadReports, "item to read", "items to read")
        : plural(figures.unreadReports, "unread report"),
    );
  }
  if (figures.snoozed > 0) parts.push(`${figures.snoozed} snoozed`);
  if (replyFailures > 0) parts.push(plural(replyFailures, "reply delivery failure"));
  return parts.join(", ");
}

/**
 * The mark's tooltip: the key that opens it, then the ring decoded in words, so the colours are
 * never the only signal. `chord` is the formatted `inbox` binding; empty when it is unbound.
 */
export function inboxMarkTooltip(
  figures: InboxMarkFigures,
  held: boolean,
  chord: string,
  replyFailures = 0,
  options: { focusedInbox?: boolean } = {},
): string {
  const head = chord ? `Inbox (${chord})` : "Inbox";
  const parts: string[] = [];
  if (held) {
    parts.push("held: your inbox dismissals or snoozes could not be read yet, so the inbox is held rather than showing rows you set aside. Retrying");
  }
  parts.push(figures.asks > 0
    ? `${figures.asks} to answer: ${figures.blocking} where the agent has stopped, ${figures.stillWorking} where it is still working`
    : "nothing to answer");
  if (figures.unreadReports > 0) {
    parts.push(
      options.focusedInbox
        ? plural(figures.unreadReports, "item to read", "items to read")
        : plural(figures.unreadReports, "unread report"),
    );
  }
  if (figures.snoozed > 0) parts.push(`${figures.snoozed} snoozed`);
  if (replyFailures > 0) parts.push(plural(replyFailures, "reply delivery failure"));
  return `${head} - ${parts.join(" · ")}`;
}

/** The most ask dots a Needs you header draws before it prints `+n`. */
export const ASK_DOTS_MAX = 8;

export type AskDot = "blocking" | "working";

/**
 * The Needs you header's dots: one per ask, blocking ones first, at most `max`, and how many
 * more there are beyond them.
 */
export function askDots(blocking: number, stillWorking: number, max = ASK_DOTS_MAX): { dots: AskDot[]; more: number } {
  const all: AskDot[] = [
    ...Array.from({ length: Math.max(0, blocking) }, () => "blocking" as const),
    ...Array.from({ length: Math.max(0, stillWorking) }, () => "working" as const),
  ];
  const dots = all.slice(0, max);
  return { dots, more: all.length - dots.length };
}

/** The asks a set of sessions holds, summed from `inboxFigures`' per-session shares. */
export function asksHeldBy(sessionIds: Iterable<string>, bySession: ReadonlyMap<string, SessionAsks>): SessionAsks {
  const sum = { blocking: 0, stillWorking: 0 };
  for (const id of sessionIds) {
    const share = bySession.get(id);
    if (!share) continue;
    sum.blocking += share.blocking;
    sum.stillWorking += share.stillWorking;
  }
  return sum;
}

/** The title bar's session bubbles under the preview, exact to the Board's columns. */
export interface TitleBarBubbles {
  /** The Needs you column's own session cards: its header pill, never its Blocked lane. */
  needYou: number;
  /** The Working column's session cards, frozen sessions included. */
  working: number;
  /** The sessions `needYou` counts, for the tooltip's causes. */
  needYouIds: readonly string[];
}

/**
 * The `need you` and `working` bubbles, from the Board's own column assignment over `sessions`.
 * The caller passes the whole fleet, unfiltered and with drawer residents in it, so the bubbles
 * are whole-fleet counts whatever the Board is filtered to. Equal to `boardColumnCounts`' Needs
 * you and Working session counts for the same input, by the same `boardColumnCount` rule.
 */
export function titleBarBubbles(sessions: readonly Session[], inputs: BoardOrderInputs = {}): TitleBarBubbles {
  const order = orderBoard(sessions, inputs);
  const needs = order.columns.find((column) => column.id === "attention");
  const working = order.columns.find((column) => column.id === "working");
  const needYouIds = !needs
    ? []
    : (blockedDrawingOf(needs, order.blockedPlacement) === "lane" ? needs.group!.sessions : needs.sessions).map((s) => s.id);
  return {
    needYou: needs ? boardColumnCount(needs, order.blockedPlacement).sessions : 0,
    working: working ? boardColumnCount(working, order.blockedPlacement).sessions : 0,
    needYouIds,
  };
}

/**
 * Why Needs you sessions hold no counted ask, by cause. Each such session adds 1 to `need you`
 * and 0 to the badge, and the `need you` tooltip names its cause. A report is never a cause: it
 * never places a session in Needs you and is never an action.
 */
export interface NeedYouGaps {
  /** Sessions whose only rows are in a category that is off, by the category of their first row. */
  categories: ReadonlyMap<InboxCategory, number>;
  /** Sessions whose only item is snoozed: a snoozed question or a snoozed Stuck row. */
  snoozed: number;
  /** Sessions whose only item was dismissed. */
  dismissed: number;
}

export const NO_NEED_YOU_GAPS: NeedYouGaps = { categories: new Map(), snoozed: 0, dismissed: 0 };

/** The sessions a row claims, for the rows a category can leave out. */
function claimedSessions(item: AttentionItem): readonly string[] {
  switch (item.kind) {
    case "session_control_request":
    case "session_dialog":
    case "session_blocked":
    case "session_stuck":
    case "session_context":
      return [item.session.id];
    case "pipeline_commission":
      return item.sessionIds;
    case "session_reviews":
    case "authoring_card":
    case "ensemble_decision":
    case "pipeline_halt":
    case "parked_finalization":
    case "worktree_cleanup":
    case "launch_failure":
    case "voice_replies":
    case "agent_reports":
      return [];
  }
}

/**
 * The causes for every Needs you session holding no counted ask, read from the fold's inputs:
 *
 * - a row in a category that is off: the session holds a row in `unrestricted`, the same fold
 *   built with every category on;
 * - otherwise only a snoozed item: a snoozed question (`snoozedSessionIds`) or a Stuck row a
 *   snooze holds back (`unrestricted.snoozedStuck`);
 * - otherwise only a dismissed item, which is the one way left for a Needs you session to hold
 *   nothing: with every category on, the backstop claims every amber session no row claims.
 *
 * `unrestricted` is called only when some session holds no counted ask, so the fleet pays for
 * the second fold only while there is a gap to explain. Over a held fold the causes mean nothing;
 * the caller names the hold instead.
 */
export function needYouGaps(
  needYouIds: readonly string[],
  bySession: ReadonlyMap<string, SessionAsks>,
  unrestricted: () => AttentionFold,
  snoozedSessionIds: ReadonlySet<string> = new Set(),
): NeedYouGaps {
  const uncounted = needYouIds.filter((id) => !bySession.has(id));
  if (uncounted.length === 0) return NO_NEED_YOU_GAPS;
  const fold = unrestricted();
  const rowCategory = new Map<string, InboxCategory>();
  for (const item of fold.items) {
    const category = INBOX_CATEGORY_OF_KIND[item.kind];
    if (category === null || category === "reports") continue;
    for (const id of claimedSessions(item)) if (!rowCategory.has(id)) rowCategory.set(id, category);
  }
  const snoozed = new Set(snoozedSessionIds);
  for (const row of fold.snoozedStuck ?? []) snoozed.add(row.session.id);
  const categories = new Map<InboxCategory, number>();
  let snoozedOnly = 0;
  let dismissedOnly = 0;
  for (const id of uncounted) {
    const category = rowCategory.get(id);
    if (category) categories.set(category, (categories.get(category) ?? 0) + 1);
    else if (snoozed.has(id)) snoozedOnly += 1;
    else dismissedOnly += 1;
  }
  return { categories, snoozed: snoozedOnly, dismissed: dismissedOnly };
}

/** What a session whose only row is in a category does, as "1 is …" reads it. */
const CATEGORY_GAP_PHRASE: Record<Exclude<InboxCategory, "reports" | "replies">, string> = {
  sessionControl: "asking to control your other sessions",
  parkedMenus: "parked on a menu",
  ensembleGates: "waiting on an ensemble gate",
  pipelines: "waiting on a pipeline",
  stuck: "stuck",
  waitingOnYou: "waiting on you",
  worktreeCleanup: "waiting on worktree cleanup",
};

/** What the `need you` tooltip says about a held Inbox, in place of the per-session causes. */
export const NEED_YOU_HELD_SENTENCE = "Your Inbox is held until your dismissals and snoozes can be read, so its asks are not counted yet";

/**
 * The `need you` bubble's tooltip: what it counts, that the Board is filtered when it is,
 * why any of those sessions adds nothing to the Inbox badge, and that clicking it opens the
 * Inbox. While the Inbox is held the hold is the one cause named.
 */
export function needYouTooltip({
  needYou,
  filtered,
  held,
  gaps,
}: {
  needYou: number;
  filtered: boolean;
  held: boolean;
  gaps: NeedYouGaps;
}): string {
  const sentences = [
    `${plural(needYou, "session")} in Needs you across the whole fleet${filtered ? " (the Board is filtered)" : ""}`,
  ];
  if (held) {
    sentences.push(NEED_YOU_HELD_SENTENCE);
  } else {
    for (const [category, n] of gaps.categories) {
      // Reports and Replies claim no session, so neither explains a Needs you session.
      if (category === "reports" || category === "replies") continue;
      sentences.push(`${n} ${n === 1 ? "is" : "are"} ${CATEGORY_GAP_PHRASE[category]}, which your Inbox categories leave out`);
    }
    if (gaps.snoozed > 0) sentences.push(`${gaps.snoozed} ${gaps.snoozed === 1 ? "has" : "have"} only a snoozed item`);
    if (gaps.dismissed > 0) sentences.push(`${gaps.dismissed} ${gaps.dismissed === 1 ? "has" : "have"} only a dismissed item`);
  }
  sentences.push("Open the inbox");
  return sentences.join(". ");
}
