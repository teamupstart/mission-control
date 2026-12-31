/**
 * The `inbox-title-bar` flag's title bar: the Orbit ring Inbox mark (its badges, ring, held
 * state, accessible name and tooltip), the Needs you header's ask dots, and the `need you` and
 * `working` bubbles counted by the Board's own columns. The browser behaviour (opening, `i`,
 * focus, routing) is `e2e/specs/inbox-title-bar.spec.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Session, SessionBlocker } from "../src/shared/types.ts";
import { BLOCKED_PLACEMENTS } from "../src/shared/protocol.ts";
import { boardColumnCounts, foldAttention, inboxFigures } from "../src/shared/inbox/index.ts";
import { InboxMark } from "../src/web/components/InboxMark.tsx";
import { Topbar } from "../src/web/components/Topbar.tsx";
import { settingsControls } from "../src/shared/settings-controls.ts";
import {
  askDots,
  asksHeldBy,
  inboxBadgeText,
  inboxMarkName,
  inboxMarkTooltip,
  inboxRingArcs,
  needYouGaps,
  titleBarBubbles,
  type InboxMarkFigures,
} from "../src/web/lib/inbox-title-bar.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { ladderDetail } from "./helpers/workflow-ladder.ts";
import { DEFAULT_TOPBAR_LAYOUT } from "../src/web/lib/topbar-items.ts";

function figures(over: Partial<InboxMarkFigures> = {}): InboxMarkFigures {
  return { asks: 0, blocking: 0, stillWorking: 0, unreadReports: 0, snoozed: 0, ...over };
}

function mark(f: InboxMarkFigures, held = false): string {
  return renderToStaticMarkup(createElement(InboxMark, { figures: f, held, chord: "I", onOpen: () => {} }));
}

const amberBadge = (html: string): string | null => /class="inbox-mark-badge"[^>]*>([^<]*)</.exec(html)?.[1] ?? null;
const neutralBadge = (html: string): string | null => /class="inbox-mark-reports"[^>]*>([^<]*)</.exec(html)?.[1] ?? null;
const ariaLabel = (html: string): string | null => /<button[^>]*aria-label="([^"]*)"/.exec(html)?.[1] ?? null;

test("the mark badges the asks in amber and the unread reports in neutral, and names the split", () => {
  const html = mark(figures({ asks: 6, blocking: 4, stillWorking: 2, unreadReports: 2 }));
  assert.equal(amberBadge(html), "6");
  assert.equal(neutralBadge(html), "2");
  assert.equal(ariaLabel(html), "Inbox, 6 to answer, 4 blocking, 2 still working, 2 items to read");
  // A real button, wrapped in the one tooltip, whose drawing is hidden from assistive tech.
  assert.match(html, /<button type="button" class="inbox-mark"/);
  assert.match(html, /<svg class="inbox-mark-ring"[^>]*aria-hidden="true"/);
  assert.match(html, /class="inbox-mark-badge" aria-hidden="true"/);
  assert.match(html, /class="inbox-mark-arc is-blocking"/);
  assert.match(html, /class="inbox-mark-arc is-working"/);
  assert.doesNotMatch(html, /inbox-mark-held/);
});

test("zero asks with unread reports: an all-track ring, no amber badge, and the neutral count", () => {
  const html = mark(figures({ unreadReports: 2 }));
  assert.equal(amberBadge(html), null);
  assert.equal(neutralBadge(html), "2");
  assert.match(html, /class="inbox-mark-track"/);
  assert.doesNotMatch(html, /inbox-mark-arc/);
  assert.equal(ariaLabel(html), "Inbox, 0 to answer, 2 items to read");
});

test("zero asks and no unread reports: no badges at all, and the mark is still drawn", () => {
  const html = mark(figures());
  assert.equal(amberBadge(html), null);
  assert.equal(neutralBadge(html), null);
  assert.match(html, /class="inbox-mark-track"/);
  assert.equal(ariaLabel(html), "Inbox, 0 to answer");
});

test("above 99 the badge reads 99+ while the accessible name gives the full total", () => {
  const html = mark(figures({ asks: 100, blocking: 100 }));
  assert.equal(amberBadge(html), "99+");
  assert.equal(ariaLabel(html), "Inbox, 100 to answer, 100 blocking, 0 still working");
  assert.equal(inboxBadgeText(0), null);
  assert.equal(inboxBadgeText(1), "1");
  assert.equal(inboxBadgeText(99), "99");
  assert.equal(inboxBadgeText(100), "99+");
});

test("held: a dashed track in place of the arcs, a held name, and each badge from the held fold's counts", () => {
  const held = "Inbox, held until your dismissals and snoozes can be read";
  // One held control request and no reports.
  const one = mark(figures({ asks: 1, blocking: 1 }), true);
  assert.match(one, /class="inbox-mark-held"[^>]*stroke-dasharray="3 3"/);
  assert.doesNotMatch(one, /inbox-mark-arc|inbox-mark-track/);
  assert.equal(amberBadge(one), "1");
  assert.equal(neutralBadge(one), null);
  assert.equal(ariaLabel(one), `${held}, 1 to answer, 1 blocking, 0 still working`);
  // No control request and two unread reports.
  const reports = mark(figures({ unreadReports: 2 }), true);
  assert.match(reports, /class="inbox-mark-held"/);
  assert.equal(amberBadge(reports), null);
  assert.equal(neutralBadge(reports), "2");
  assert.equal(ariaLabel(reports), `${held}, 0 to answer, 2 items to read`);
  // Neither.
  const neither = mark(figures(), true);
  assert.match(neither, /class="inbox-mark-held"/);
  assert.equal(amberBadge(neither), null);
  assert.equal(neutralBadge(neither), null);
  assert.equal(ariaLabel(neither), `${held}, 0 to answer`);
});

test("the tooltip names the key and decodes the ring in words", () => {
  assert.equal(
    inboxMarkTooltip(figures({ asks: 6, blocking: 4, stillWorking: 2, unreadReports: 2, snoozed: 1 }), false, "I"),
    "Inbox (I) - 6 to answer: 4 where the agent has stopped, 2 where it is still working · 2 unread reports · 1 snoozed",
  );
  assert.equal(inboxMarkTooltip(figures(), false, "I"), "Inbox (I) - nothing to answer");
  // An unbound key leaves the parenthesis out rather than printing an empty one.
  assert.equal(inboxMarkTooltip(figures(), false, ""), "Inbox - nothing to answer");
  assert.match(inboxMarkTooltip(figures(), true, "I"), /^Inbox \(I\) - held: your inbox dismissals or snoozes could not be read yet/);
  assert.equal(inboxMarkName(figures({ asks: 1, blocking: 1, snoozed: 3 }), false), "Inbox, 1 to answer, 1 blocking, 0 still working, 3 snoozed");
});

test("the ring's arcs are proportional to the blocking and still-working asks and fill it together", () => {
  assert.deepEqual(inboxRingArcs(4, 2), { amber: 4 / 6, blue: 2 / 6 });
  assert.deepEqual(inboxRingArcs(3, 0), { amber: 1, blue: 0 });
  assert.deepEqual(inboxRingArcs(0, 5), { amber: 0, blue: 1 });
  assert.deepEqual(inboxRingArcs(0, 0), { amber: 0, blue: 0 });
  // Drawn: the blue arc starts where the amber one ends.
  const html = mark(figures({ asks: 4, blocking: 1, stillWorking: 3 }));
  const circumference = 2 * Math.PI * 13.5;
  const amber = /class="inbox-mark-arc is-blocking"[^>]*stroke-dasharray="([\d.]+) /.exec(html)?.[1];
  const blue = /class="inbox-mark-arc is-working"[^>]*stroke-dasharray="([\d.]+) /.exec(html)?.[1];
  assert.ok(amber && blue);
  assert.ok(Math.abs(Number(amber) - circumference / 4) < 1e-9);
  assert.ok(Math.abs(Number(blue) - (circumference * 3) / 4) < 1e-9);
  assert.match(html, new RegExp(`stroke-dashoffset="-${Number(amber)}"`));
});

test("the Needs you dots draw one per ask, blocking first, at most eight and then +n", () => {
  assert.deepEqual(askDots(2, 1), { dots: ["blocking", "blocking", "working"], more: 0 });
  assert.deepEqual(askDots(0, 0), { dots: [], more: 0 });
  const many = askDots(7, 4);
  assert.equal(many.dots.length, 8);
  assert.deepEqual(many.dots.slice(6), ["blocking", "working"]);
  assert.equal(many.more, 3);
  assert.deepEqual(askDots(8, 0), { dots: Array(8).fill("blocking"), more: 0 });
  assert.deepEqual(askDots(9, 0).more, 1);
  const shares = new Map([
    ["a", { blocking: 2, stillWorking: 0 }],
    ["b", { blocking: 0, stillWorking: 1 }],
    ["elsewhere", { blocking: 5, stillWorking: 5 }],
  ]);
  assert.deepEqual(asksHeldBy(["a", "b", "none"], shares), { blocking: 2, stillWorking: 1 });
});

function blocker(): SessionBlocker {
  return {
    id: "blocker", kind: "question", reason: "Need the retention window", waitingOn: "Dana",
    resumeWhen: "Dana answers", details: null, referenceUrl: null, startedAt: 1, updatedAt: 1,
    checkedAt: null, reply: null,
  };
}

/** A fleet with a frozen working session, Blocked sessions and a resident the drawer holds. */
function fleet(): Session[] {
  const frozen = { reason: "operator", phase: "frozen", since: 1, interrupted: null, stopped: true } as unknown as Session["pause"];
  return [
    mkSession({ id: "ask", name: "ask", state: "awaiting_input" }),
    mkSession({ id: "ask-2", name: "ask-2", state: "awaiting_input" }),
    mkSession({ id: "resident-ask", name: "resident-ask", state: "awaiting_input" }),
    mkSession({ id: "work", name: "work" }),
    mkSession({ id: "work-frozen", name: "work-frozen", pause: frozen }),
    mkSession({ id: "idle-blocked", name: "idle-blocked", state: "idle", blocker: blocker() }),
    mkSession({ id: "idle", name: "idle", state: "idle" }),
    mkSession({ id: "gone", name: "gone", state: "exited" }),
  ];
}

for (const placement of BLOCKED_PLACEMENTS) {
  test(`need you and working equal the Board's column counts with blocked sessions ${placement}`, () => {
    // The whole fleet: the frozen session and the drawer's resident are both in it.
    const sessions = fleet();
    const bubbles = titleBarBubbles(sessions, { blockedPlacement: placement });
    const counts = boardColumnCounts(sessions, { blockedPlacement: placement });
    assert.equal(bubbles.needYou, counts.attention.sessions);
    assert.equal(bubbles.working, counts.working.sessions);
    assert.equal(bubbles.needYou, 3, "the drawer resident counts; a Blocked lane never does");
    assert.equal(bubbles.working, 2, "a frozen session keeps its Working column and its count");
    assert.deepEqual([...bubbles.needYouIds].sort(), ["ask", "ask-2", "resident-ask"]);
  });
}

test("the title bar under the preview: the mark is the last control, and the three inbox segments are gone", () => {
  const props = {
    layout: DEFAULT_TOPBAR_LAYOUT,
    page: "fleet",
    onNavigatePage: () => {},
    filter: "",
    onFilterChange: () => {},
    connected: true,
    keepAwake: null,
    sessions: 4,
    attention: 2,
    working: 1,
    inbox: 3,
    snoozed: 1,
    toRead: 2,
    onOpenInbox: () => {},
    fleetCost: null,
    costView: "usd" as const,
    onOpenCostSettings: () => {},
    scheduleAttentionCount: 0,
    onOpenMissions: () => {},
    foreman: { status: "off" } as never,
    onOpenModels: () => {},
    onOpenForemanSettings: () => {},
    onOpenDispatch: () => {},
    onOpenFeedback: () => {},
    gearDot: null,
    gearPhrase: null,
    onGear: () => {},
    alertSettings: {} as never,
    updateAlerts: () => {},
    away: null,
    setAway: async () => {},
    buffered: null,
  };
  let off: string;
  let on: string;
  try {
    off = renderToStaticMarkup(createElement(Topbar, props));
    on = renderToStaticMarkup(createElement(Topbar, {
      ...props,
      inboxMark: { figures: figures({ asks: 3, blocking: 3, unreadReports: 2, snoozed: 1 }), held: false },
      needYouTip: "2 sessions in Needs you across the whole fleet",
    }));
  } catch (error) {
    // The bar mounts hooks with live stores; the static render is only a markup check.
    throw new Error(`Topbar did not render statically: ${String(error)}`);
  }
  assert.match(off, /to answer/);
  assert.doesNotMatch(off, /class="inbox-mark/);
  for (const word of [">to answer<", ">snoozed<", ">to read<"]) assert.doesNotMatch(on, new RegExp(word), word);
  assert.match(on, /need you/);
  // `need you` is an interactive button in both modes, while `sessions` and `working` stay plain readouts.
  for (const [mode, html] of [["on", on], ["off", off]] as const) {
    const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
    const needYou = buttons.find(([, , inner]) => inner!.includes("need you"));
    assert.ok(needYou, `need you renders as a button with the preview ${mode}`);
    assert.match(needYou[1]!, /\btype="button"/);
    assert.match(needYou[1]!, /\baria-describedby="[^"]+"/);
    assert.match(needYou[2]!, /\b2\b/);
    assert.equal(buttons.some(([, , inner]) => inner!.includes("sessions")), false, `sessions is not a button (${mode})`);
    assert.equal(buttons.some(([, , inner]) => inner!.includes("working")), false, `working is not a button (${mode})`);
  }
  assert.match(off, /2 sessions are waiting on you\. Open the inbox/, "fallback need you tooltip states that it opens the inbox");
  assert.match(on, /aria-label="Inbox, 3 to answer, 3 blocking, 0 still working, 2 items to read, 1 snoozed"/);
  // The last control in the action cluster, after the tools group.
  const actions = on.slice(on.indexOf('class="topbar-actions"'));
  assert.ok(actions.indexOf("tb-tools") < actions.indexOf('class="inbox-mark'), "the mark follows the tools group");
});

test("the Inbox key's settings entry is offered unless the flag is switched off", () => {
  const ids = (flags: Parameters<typeof settingsControls>[0]) => settingsControls(flags).map((control) => control.id);
  // Default-on: offered with no choice stored, with or without Enable all.
  assert.equal(ids({ enableAll: false, overrides: {} }).includes("keyboard-inbox"), true);
  assert.equal(ids({ enableAll: true, overrides: {} }).includes("keyboard-inbox"), true);
  // A stored off hides it, even with Enable all on.
  assert.equal(ids({ enableAll: false, overrides: { "inbox-title-bar": false } }).includes("keyboard-inbox"), false);
  assert.equal(ids({ enableAll: true, overrides: { "inbox-title-bar": false } }).includes("keyboard-inbox"), false);
  // On: the entry is searchable beside every other shortcut, none of which the flag hides.
  const keyboard = (all: string[]) => all.filter((id) => id.startsWith("keyboard-"));
  const on = keyboard(ids({ enableAll: false, overrides: {} }));
  assert.equal(on.includes("keyboard-inbox"), true);
  const off = keyboard(ids({ enableAll: false, overrides: { "inbox-title-bar": false } }));
  assert.deepEqual(on.filter((id) => id !== "keyboard-inbox"), off);
});

test("needYouGaps attributes a session with both a session control request and a workflow run to sessionControl first", () => {
  const session = mkSession({
    id: "s-both",
    name: "Shepherd",
    state: "awaiting_input",
    sessionControlRequest: { id: "ctrl-1", reason: "Steer another session", requestedAt: 500 },
  });
  const run = {
    ...ladderDetail("changes").summary,
    id: "wf-1",
    sessionId: session.id,
    attention: { need: "hard" as const, since: 100, cause: "out of rounds", stopKey: "wf-1:hard" },
  };
  const hidden = foldAttention({
    sessions: [session],
    reviews: [],
    ensembles: [],
    workflowRuns: [run],
    categories: { sessionControl: false, workflowRuns: false },
  });
  const gaps = needYouGaps(
    [session.id],
    inboxFigures(hidden).bySession,
    () => foldAttention({ sessions: [session], reviews: [], ensembles: [], workflowRuns: [run] }),
  );
  assert.deepEqual([...gaps.categories.entries()], [["sessionControl", 1]]);
});
