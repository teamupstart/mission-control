import assert from "node:assert/strict";
import test from "node:test";
import { spansText } from "../src/mod/pane/roles.ts";
import { NOT_READ, slotOutcome, stepOutcome } from "../src/modv2/hooks/inbox-controller.ts";
import { groupInbox, numberedResidents, numberedSessions } from "../src/modv2/hooks/inbox-model.ts";
import { inboxNodes, sheetNodes, slotChord, type InboxActions, type InboxNode, type InboxSnapshot } from "../src/modv2/hooks/inbox-view.ts";
import { HEADLESS_SHORTCUTS, commandAction, boundChords } from "../src/shared/headless-shortcuts.ts";
import { inbox, item, resident } from "./helpers/modv2-inbox-fixtures.ts";

// The modv2 pane's keyboard shortcuts: what `ctrl+x 1` to `9` and `ctrl+x r 1` to `9` number, where
// `]` and `[` step, and what the cards and the sheet draw. The plugin's commands run these pure parts.

const LIVE = inbox(
  [
    item({ taskId: "late", title: "late", startedAt: 300, changedAt: 9_000 }),
    item({ taskId: "early", title: "early", startedAt: 100, changedAt: 1_000 }),
    item({ taskId: "ask", title: "ask", state: "waiting", startedAt: 200, changedAt: 5_000 }),
    item({ taskId: "ready", title: "ready", state: "ready", startedAt: 50, runtime: null }),
    item({ taskId: "queued", title: "queued", state: "queued", runtime: null }),
    item({ taskId: "res-task", title: "resident's", startedAt: 10, resident: { runId: "r1", name: "Librarian" } } as Parameters<typeof item>[0]),
  ],
  ["ask"],
);
const RESIDENTS = [
  resident({ runId: "r1", taskId: "res-1", name: "Librarian" }),
  resident({ runId: "r2", taskId: "res-2", name: "Gardener", loopState: "ended" }),
  resident({ runId: "r3", taskId: "res-3", name: "Scout", needsYou: true }),
];
const SECTIONS = groupInbox(LIVE, RESIDENTS, { launchOrder: true });

test("sessions are numbered by launch, and one that needs you keeps its number", () => {
  assert.deepEqual(numberedSessions(LIVE).map((s) => s.taskId), ["early", "ask", "late"]);
  assert.deepEqual(SECTIONS.numbered.sessions.map((s) => s.taskId), ["early", "ask", "late"]);
  // The same order whichever item changed last, so a number holds while its session works.
  const reordered = inbox([...LIVE.items].reverse(), ["ask"]);
  assert.deepEqual(numberedSessions(reordered).map((s) => s.taskId), ["early", "ask", "late"]);
});

test("an item from a daemon too old to send startedAt goes last, ties broken by title then task", () => {
  const old = inbox([item({ taskId: "b", title: "same" }), item({ taskId: "a", title: "same" }), item({ taskId: "z", title: "zed", startedAt: 5 })]);
  assert.deepEqual(numberedSessions(old).map((s) => s.taskId), ["z", "a", "b"]);
});

test("residents are numbered in the daemon's order, skipping only those that ended", () => {
  assert.deepEqual(numberedResidents(RESIDENTS).map((r) => r.name), ["Librarian", "Scout"]);
});

test("Running orders by launch only while the shortcuts number it", () => {
  assert.deepEqual(SECTIONS.sessions.map((s) => s.taskId), ["early", "late"]);
  assert.deepEqual(groupInbox(LIVE, RESIDENTS).sessions.map((s) => s.taskId), ["late", "early"], "otherwise most recently changed first");
});

test("a slot opens the session or resident it numbers, and an empty one says how many there are", () => {
  assert.deepEqual(slotOutcome(SECTIONS, "session", 2), { kind: "follow", target: { taskId: "ask", title: "ask" } });
  assert.deepEqual(slotOutcome(SECTIONS, "resident", 2), { kind: "follow", target: { taskId: "res-3", title: "Scout" } });
  assert.deepEqual(slotOutcome(SECTIONS, "session", 4), { kind: "refused", text: "No running session 4: 3 are running." });
  assert.deepEqual(slotOutcome(SECTIONS, "resident", 3), { kind: "refused", text: "No resident 3: 2 are looping." });
  const empty = groupInbox(inbox([]), [], { launchOrder: true });
  assert.deepEqual(slotOutcome(empty, "session", 1), { kind: "refused", text: "No running sessions right now." });
  assert.deepEqual(slotOutcome(empty, "resident", 1), { kind: "refused", text: "No residents right now." });
  const one = groupInbox(inbox([item({ taskId: "x", startedAt: 1 })]), [resident({ runId: "q", taskId: "q" })], { launchOrder: true });
  assert.equal((slotOutcome(one, "session", 2) as { text: string }).text, "No running session 2: 1 is running.");
  assert.equal((slotOutcome(one, "resident", 2) as { text: string }).text, "No resident 2: 1 is looping.");
});

test("] and [ step within the kind followed, wrapping at either end", () => {
  const to = (followed: string | null, delta: 1 | -1) => {
    const outcome = stepOutcome(SECTIONS, followed, delta);
    return outcome.kind === "follow" ? outcome.target.taskId : outcome.text;
  };
  assert.equal(to(null, 1), "early", "nothing followed starts on the first session");
  assert.equal(to(null, -1), "late", "or the last, stepping back");
  assert.equal(to("early", 1), "ask");
  assert.equal(to("late", 1), "early", "wraps forward");
  assert.equal(to("early", -1), "late", "wraps back");
  assert.equal(to("res-1", 1), "res-3", "a resident steps to the next resident, not a session");
  assert.equal(to("res-3", 1), "res-1");
  assert.equal(to("gone", 1), "early", "a session that left the numbering steps from the end it wraps to");
  assert.equal(to("gone", -1), "late");
  assert.equal(to(null, 1), "early");
  const none = groupInbox(inbox([]), RESIDENTS, { launchOrder: true });
  assert.equal(stepOutcome(none, null, 1).kind, "refused");
  assert.match(NOT_READ, /has not answered yet/);
});

const ALL_BOUND = boundChords({ bindings: [{ context: "Chat", bindings: Object.fromEntries(HEADLESS_SHORTCUTS.map((s) => [s.chord, commandAction(s.command)])) }] });

const actions = { toggleSheet: () => true } as unknown as InboxActions;

function lines(nodes: readonly InboxNode[]): string[] {
  return nodes.flatMap((node) => {
    if (node.kind === "text") return [spansText(node.line.spans)];
    if (node.kind === "button") return [`[${node.button.label}]`];
    if (node.kind === "card") return [spansText(node.card.heading)];
    return [];
  });
}

function snapshot(overrides: Partial<InboxSnapshot> = {}): InboxSnapshot {
  return {
    health: "live", sections: SECTIONS, dashboardUrl: "http://127.0.0.1:7317/", tab: "sessions", now: 0, chat: null, notice: null,
    answering: null, answerDrafts: new Map(), changing: null, changeDrafts: new Map(), acting: null,
    shortcuts: { chords: ALL_BOUND, sheet: false },
    ...overrides,
  };
}

test("a card carries the keycap of the chord that opens it, as the person bound it", () => {
  // Running shows "early" and "late"; "ask" needs you, so it is under Needs you, yet keeps slot 2.
  const capped = lines(inboxNodes(snapshot(), 48, actions)).filter((l) => l.includes("⌃"));
  assert.equal(capped.length, 2);
  assert.match(capped[0]!, /early {2}⌃x 1$/);
  assert.match(capped[1]!, /late {2}⌃x 3$/);
  assert.match(lines(inboxNodes(snapshot({ tab: "needs-you" }), 48, actions)).find((l) => l.includes("ask"))!, /ask, needs you {2}⌃x 2$/);
  const rebound = new Map(ALL_BOUND).set("mission-session-1", "alt+1");
  assert.equal(slotChord({ shortcuts: { chords: rebound, sheet: false } }, SECTIONS, "early"), "alt+1");
  assert.equal(slotChord({ shortcuts: { chords: ALL_BOUND, sheet: false } }, SECTIONS, "res-3"), "ctrl+x r 2");
  const unbound = new Map(ALL_BOUND);
  unbound.delete("mission-session-1");
  assert.equal(slotChord({ shortcuts: { chords: unbound, sheet: false } }, SECTIONS, "early"), null, "a chord bound nowhere draws no keycap");
  assert.equal(slotChord({ shortcuts: null }, SECTIONS, "early"), null, "and the flag off draws none at all");
  assert.equal(lines(inboxNodes(snapshot({ shortcuts: null }), 48, actions)).some((l) => l.includes("⌃")), false);
});

test("a long title is clipped so the keycap still shows", () => {
  const long = groupInbox(inbox([item({ taskId: "l", title: "a-very-long-session-title-that-will-not-fit-in-the-pane", startedAt: 1 })]), [], { launchOrder: true });
  const heading = lines(inboxNodes(snapshot({ sections: long }), 32, actions)).find((l) => l.includes("⌃x 1"));
  assert.ok(heading, "the keycap is drawn");
  assert.ok(heading.length <= 32, `the heading fits: ${heading}`);
});

test("the sheet lists every shortcut with its chord, slots as one row, and leads back to the list", () => {
  // At the docked pane's width, every label reads whole.
  const sheet = lines(sheetNodes({ chords: ALL_BOUND, sheet: true }, 48, actions));
  assert.equal(sheet[0], "[← Back to inbox]");
  assert.equal(sheet[1], "Keyboard shortcuts");
  const rows = sheet.slice(3, -2);
  assert.deepEqual(rows.map((r) => r.replace(/\s+/g, " ")), [
    "⌃x i Open, close, or back to list",
    "⌃x d Open the dispatch launcher",
    "⌃x a Cycle the task's agent",
    "⌃x m Cycle the task's model",
    "⌃x w Cycle the task's After work",
    "⌃x 1 … ⌃x 9 Open running session 1 to 9",
    "⌃x r 1 … ⌃x r 9 Open resident chat 1 to 9",
    "⌃x ] Next session or resident",
    "⌃x [ Previous session or resident",
    "⌃x / Show or hide these shortcuts",
  ]);
  assert.match(sheet.at(-2)!, /^Esc returns to your prompt/);
  // A jump lands in the composer, where Claude Code runs no chord, so the sheet says how to free them.
  assert.equal(sheet.at(-1), "While you type a message, press Esc or Shift+Tab before a shortcut.");
  assert.equal(rows.some((r) => r.includes("…") && !r.includes("⌃x 1 …") && !r.includes("⌃x r 1 …")), false, "no label is clipped");
  assert.deepEqual(lines(inboxNodes(snapshot({ shortcuts: { chords: ALL_BOUND, sheet: true } }), 48, actions)).slice(0, 2), sheet.slice(0, 2), "the open sheet takes the list's place");
});

test("the sheet names what is not bound and the command that binds it", () => {
  const some = new Map(ALL_BOUND);
  some.delete("mission-key-dispatch");
  some.delete("mission-session-9");
  const sheet = lines(sheetNodes({ chords: some, sheet: true }, 48, actions)).map((r) => r.replace(/\s+/g, " "));
  assert.ok(sheet.includes("not bound Open the dispatch launcher"));
  assert.ok(sheet.includes("⌃x 1 … (8 of 9) Open running session 1 to 9"));
  assert.ok(sheet.includes("Run `mctl setup` to bind the missing ones."));
  assert.equal(lines(sheetNodes({ chords: ALL_BOUND, sheet: true }, 60, actions)).some((r) => r.includes("mctl setup")), false, "nothing to bind, nothing said");
});
