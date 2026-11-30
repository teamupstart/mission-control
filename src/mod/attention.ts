import type { HomeDispatchInbox, HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import type { ModBand } from "./host.ts";
import { span, spansText, STATE_GLYPH, worstState, type PaneSpan } from "./pane/roles.ts";

/**
 * The glance layer's decisions (spec 7.12), as pure functions of the inbox: what needs the
 * person, which of it is new, and the band that says so. Nothing here touches
 * the host, so every rule is a plain assertion.
 *
 * Quiet by construction: the band exists only while something needs the person, a toast fires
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

/**
 * The band above the prompt (spec 7.12), the whole glance layer beside toasts: a worst-state glyph,
 * `Mission Control  N waiting · N blocked · N running`, then the `1 Open` button. It exists only
 * while something waits or is blocked. The text is coloured by role and the row never is, so a
 * person's theme decides the colours and a monochrome terminal still reads the glyphs.
 */
export function bandFor(inbox: HomeDispatchInbox): ModBand | undefined {
  const waiting = needsYouItems(inbox);
  if (waiting.length === 0) return undefined;
  const blocked = waiting.filter((item) => item.state === "blocked").length;
  const worst = worstState(inbox);
  const glyph = worst === "blocked" ? STATE_GLYPH.blocked : STATE_GLYPH.waiting;
  const running = inbox.counts.running ?? 0;
  const spans: PaneSpan[] = [
    span("Mission Control", "strong"),
    span("  "),
    span(`${waiting.length - blocked} waiting`, "waiting"),
    span(" · ", "meta"),
    span(`${blocked} blocked`, "blocked"),
    span(" · ", "meta"),
    span(`${running} running`, "running"),
  ];
  return {
    glyph: glyph.glyph,
    role: glyph.role,
    spans,
    text: `${glyph.glyph} ${spansText(spans)}`,
    button: { label: "1 Open", hotkey: "1" },
  };
}
