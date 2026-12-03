import type { HomeDispatchGlobal, HomeDispatchInbox, HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { STATUS_LABEL, STATUS_LEAD, STATUS_SEPARATOR, statusLine, statusSegments, type StatusSegmentKind } from "@shared/home-dispatch-status.ts";
import type { ModBand } from "./host.ts";
import { span, spansText, STATE_GLYPH, type PaneRole, type PaneSpan } from "./pane/roles.ts";

/**
 * The glance layer's decisions (spec 7.12), as pure functions of the inbox: what needs the
 * person, which of it is new, and the band that says so. Nothing here touches
 * the host, so every rule is a plain assertion.
 *
 * Quiet by construction: the band is one row (dim while nothing needs the person), a toast fires
 * once per new item, and nothing colours a background. There is no status entry (spec 7.12).
 */

/** Longest task title a toast or the status entry quotes, in characters. */
const TITLE_MAX = 48;

function short(title: string): string {
  const flat = title.replace(/\s+/g, " ").trim();
  return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1)}…` : flat;
}

/** The items that need the person, in the daemon's order (`needsYou` is already ordered). */
export function needsYouItems(inbox: HomeDispatchInbox): HomeDispatchInboxItem[] {
  const byId = new Map(inbox.items.map((item) => [item.taskId, item]));
  const out: HomeDispatchInboxItem[] = [];
  for (const id of inbox.needsYou) {
    const item = byId.get(id);
    if (item) out.push(item);
  }
  return out;
}

/**
 * One key per ask: the task and the review it is waiting on. A replaced question is a new ask
 * and toasts again; the same question seen on every poll does not.
 */
export function attentionKey(item: HomeDispatchInboxItem): string {
  return `${item.taskId}:${item.pending?.reviewId ?? item.state}`;
}

const ASKS: Record<NonNullable<HomeDispatchInboxItem["pending"]>["kind"], string> = {
  question: "asks a question",
  plan: "needs plan approval",
  "plan-decisions": "needs plan decisions",
  diff: "needs a review",
  "plan-review": "needs a plan review",
  "resident-request": "has a resident request",
};

function toastFor(item: HomeDispatchInboxItem): string {
  const what = item.pending ? ASKS[item.pending.kind] : "is blocked";
  return `Mission Control: "${short(item.title)}" ${what}`;
}

export interface AttentionMemory {
  /** Keys of the asks already shown. */
  asks: ReadonlySet<string>;
  /** Each task's last state, to see a task become ready or fail. */
  states: ReadonlyMap<string, HomeDispatchInboxItem["state"]>;
}

/**
 * The toasts for what is new since `memory`, and the memory to carry forward. With no `memory`
 * (the first poll) nothing toasts: the banner and the band already say what was waiting when
 * the session opened, and a toast per old item would be noise.
 */
export function nextAttention(
  memory: AttentionMemory | null,
  inbox: HomeDispatchInbox,
): { toasts: string[]; memory: AttentionMemory } {
  const asks = new Set<string>();
  const states = new Map<string, HomeDispatchInboxItem["state"]>();
  const toasts: string[] = [];
  for (const item of needsYouItems(inbox)) {
    const key = attentionKey(item);
    asks.add(key);
    if (memory && !memory.asks.has(key)) toasts.push(toastFor(item));
  }
  for (const item of inbox.items) {
    states.set(item.taskId, item.state);
    const before = memory?.states.get(item.taskId);
    if (memory && before !== undefined && before !== item.state) {
      if (item.state === "ready") toasts.push(`Mission Control: "${short(item.title)}" is ready`);
      else if (item.state === "failed") toasts.push(`Mission Control: "${short(item.title)}" failed`);
    }
  }
  return { toasts, memory: { asks, states } };
}

/** The band button that toggles the pane: its hotkey, and the label for each state. */
export const PANE_HOTKEY = "1";
export const PANE_BUTTON_OPEN = `${PANE_HOTKEY} Open`;
export const PANE_BUTTON_CLOSE = `${PANE_HOTKEY} Close`;

/**
 * The counts the band shows: the inbox's `global` block, so the band agrees with the Electron app and
 * `mctl status --line`. A daemon from before that block answers without it, and then the band falls back
 * to this session's own counts rather than going blank.
 */
function globalOf(inbox: HomeDispatchInbox): HomeDispatchGlobal {
  if (inbox.global) return inbox.global;
  const needing = needsYouItems(inbox);
  const blocked = needing.filter((item) => item.state === "blocked").length;
  return {
    running: inbox.counts.running ?? 0,
    waiting: needing.length - blocked,
    blocked,
    queued: inbox.counts.queued ?? 0,
    ready: inbox.counts.ready ?? 0,
    slots: inbox.slots,
  };
}

const SEGMENT_ROLE: Record<StatusSegmentKind, PaneRole> = {
  running: "running",
  waiting: "waiting",
  blocked: "blocked",
  ready: "ready",
  queued: "meta",
  slots: "meta",
};

/**
 * The band above the prompt (spec 7.12), always on while the person is connected. Two states, one
 * set of numbers (`statusSegments`, shared with `mctl status --line`):
 *
 * - Needs you: a worst-state glyph, the coloured status line and the `1 Open` (or `1 Close`) button, while any task
 *   anywhere waits or is blocked.
 * - Idle: one dim row with the same line and the same `1` toggle, so a person sees what is in flight and can
 *   open or close the pane from it. The person's setting (`prefs.idleBandHidden`) turns this row off.
 *
 * The text is coloured by role and the row never is, so a person's theme decides the colours and a
 * monochrome terminal still reads the glyphs. Nothing here decides "daemon down" or "flag off": the
 * core clears the band in those phases and never calls this.
 */
export function bandFor(inbox: HomeDispatchInbox, paneOpen = false): ModBand | undefined {
  // The pane toggle (spec 7.22): one key, labelled with what it does now. It is on both rows, so the key never vanishes while idle.
  const button = { label: paneOpen ? PANE_BUTTON_CLOSE : PANE_BUTTON_OPEN, hotkey: PANE_HOTKEY };
  const global = globalOf(inbox);
  const needsYou = global.waiting + global.blocked > 0;
  const segments = statusSegments(global);
  const line = statusLine(global);
  if (!needsYou) {
    if (inbox.prefs?.idleBandHidden) return undefined;
    return {
      glyph: "",
      role: "meta",
      spans: [span(line, "meta")],
      text: line,
      button,
    };
  }
  const glyph = global.blocked > 0 ? STATE_GLYPH.blocked : STATE_GLYPH.waiting;
  const spans: PaneSpan[] = [span(STATUS_LABEL, "strong"), span(STATUS_LEAD)];
  segments.forEach((segment, i) => {
    if (i > 0) spans.push(span(STATUS_SEPARATOR, "meta"));
    spans.push(span(segment.text, SEGMENT_ROLE[segment.kind]));
  });
  return {
    glyph: glyph.glyph,
    role: glyph.role,
    spans,
    text: `${glyph.glyph} ${spansText(spans)}`,
    button,
  };
}
