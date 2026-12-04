import assert from "node:assert/strict";
import test from "node:test";
import { launcherMenuRows, type LauncherMenuRow } from "../src/shared/launcher-menu.ts";
import {
  EMPTY_DESCRIPTION_HINT,
  HIDDEN,
  TOOL_BUSY,
  TOOL_CANCELLED,
  canParkPrompt,
  chipOwnsKeys,
  initialState,
  decideKey,
  step,
  takesPromptText,
  type LauncherEvent,
  type LauncherState,
  type TaskProposal,
} from "../src/modv2/hooks/launcher-model.ts";

const ROWS = launcherMenuRows();
const row = (id: LauncherMenuRow["id"], kind?: string): LauncherMenuRow =>
  ROWS.find((r) => r.id === id && (kind === undefined || (r.id === "kind" && r.kind === kind)))!;

/** Runs events from `state` and returns the last state with every effect, in order. */
function run(state: LauncherState, ...events: LauncherEvent[]) {
  const effects = [];
  for (const event of events) {
    const next = step(state, event);
    state = next.state;
    effects.push(...next.effects);
  }
  return { state, effects };
}

const MENU: LauncherState = { phase: "menu", highlight: 0 };
const PROPOSAL: TaskProposal = { kind: "bugfix", repo: null, afterWork: null, when: "now", title: "Fix flaky retry test", words: "the retry test flakes", context: "poller.ts" };

test("the menu is awaited only on a fresh start, and shows only when the daemon offers it", () => {
  assert.deepEqual(initialState(false), HIDDEN);
  assert.deepEqual(run(initialState(true), { type: "registered", offered: true }).state, MENU);
  assert.deepEqual(run(initialState(true), { type: "registered", offered: false }).state, HIDDEN);
});

test("a slow daemon or the person typing first means plain chat", () => {
  assert.deepEqual(run(initialState(true), { type: "timedOut" }, { type: "registered", offered: true }).state, HIDDEN, "a late answer draws nothing");
  assert.deepEqual(run(initialState(true), { type: "typed" }, { type: "registered", offered: true }).state, HIDDEN);
  assert.deepEqual(run(MENU, { type: "typed" }).state, HIDDEN, "the first character is Just chat");
  assert.deepEqual(run(initialState(true), { type: "registered", offered: true }, { type: "timedOut" }).state, MENU, "the wait ends with the answer: a menu already shown stays");
  assert.deepEqual(run(MENU, { type: "cancel" }).state, HIDDEN);
});

test("arrows move the highlight and wrap at both ends", () => {
  const n = ROWS.length;
  assert.deepEqual(run(MENU, { type: "arrow", delta: 1, rowCount: n }).state, { phase: "menu", highlight: 1 });
  assert.deepEqual(run(MENU, { type: "arrow", delta: -1, rowCount: n }).state, { phase: "menu", highlight: n - 1 });
  assert.deepEqual(run({ phase: "menu", highlight: n - 1 }, { type: "arrow", delta: 1, rowCount: n }).state, MENU);
});

test("the first highlighted row is the first kind; Just chat closes the menu, a kind opens its chip", () => {
  assert.deepEqual(ROWS[0], row("kind", "ship"), "the menu opens on highlight 0: the first kind");
  assert.deepEqual(run(MENU, { type: "pick", row: row("chat") }), { state: HIDDEN, effects: [] });
  assert.deepEqual(run(MENU, { type: "pick", row: row("chat"), index: ROWS.length - 1 }), { state: HIDDEN, effects: [] }, "by its digit, the last row");
  assert.deepEqual(run(MENU, { type: "pick", row: row("kind", "scout") }).state, {
    phase: "chip", origin: "menu", task: { kind: "scout", repo: null, afterWork: null, when: "now" }, picker: false,
  });
});

test("a menu chip files the prompt's words, trimmed, and needs some", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "bugfix") }).state;
  const empty = run(chip, { type: "submit", words: "   " });
  assert.equal(empty.state.phase, "chip");
  assert.equal(empty.state.phase === "chip" && empty.state.error, EMPTY_DESCRIPTION_HINT);
  assert.deepEqual(empty.effects, []);
  const filed = run(chip, { type: "submit", words: " the retry test flakes " });
  assert.equal(filed.state.phase, "filing");
  assert.deepEqual(filed.effects, [
    { type: "clearPrompt", text: "the retry test flakes" },
    { type: "file", task: { kind: "bugfix", repo: null, afterWork: null, when: "now" }, words: "the retry test flakes" },
  ], "the prompt empties at Enter, as a sent prompt does, while the words are filed");
});

test("filing reports its progress, then leaves the receipt in the conversation and a toast", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "ship") }).state;
  const sending = run(chip, { type: "submit", words: "add a flag" }).state;
  assert.equal(sending.phase === "filing" && sending.progress, undefined, "still sending: no step named yet");
  const starting = run(sending, { type: "progress", line: "Starting Ship a change in web…" }).state;
  assert.equal(starting.phase === "filing" && starting.progress, "Starting Ship a change in web…");
  assert.deepEqual(run(starting, { type: "filed", line: "Started: Ship a change in web." }), { state: HIDDEN, effects: [
    { type: "clearPrompt", text: "add a flag" },
    { type: "log", text: "Started: Ship a change in web." },
    { type: "toast", text: "Started: Ship a change in web." },
  ] }, "a menu chip never answers a tool");
  assert.deepEqual(run(chip, { type: "progress", line: "x" }), { state: chip, effects: [] }, "progress belongs to a filing");
});

test("a tool proposal's receipt goes to Claude and a toast, not the conversation", () => {
  const proposed = run(HIDDEN, { type: "propose", task: PROPOSAL }).state;
  const done = run(proposed, { type: "submit", words: "" }, { type: "filed", line: "Started" });
  assert.equal(done.effects.some((effect) => effect.type === "log" || effect.type === "clearPrompt"), false);
  assert.deepEqual(done.effects.slice(1), [{ type: "toast", text: "Started" }, { type: "answerTool", line: "Started" }]);
});

test("a refusal returns to the chip with the daemon's sentence and puts the words back", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "ship") }).state;
  const refused = run(chip, { type: "submit", words: "add a flag" }, { type: "refused", line: "unknown repository foo" });
  assert.deepEqual(refused.state, { phase: "chip", origin: "menu", task: { kind: "ship", repo: null, afterWork: null, when: "now" }, picker: false, error: "unknown repository foo" });
  assert.deepEqual(refused.effects.at(-1), { type: "fillPrompt", text: "add a flag" });
});

test("a tool proposal opens the same chip, files the person's words, and answers the tool", () => {
  const chip = run(HIDDEN, { type: "propose", task: PROPOSAL }).state;
  assert.deepEqual(chip, { phase: "chip", origin: "tool", task: PROPOSAL, picker: false });
  const done = run(chip, { type: "submit", words: "" }, { type: "filed", line: "Started t2" });
  assert.deepEqual(done.effects, [
    { type: "file", task: PROPOSAL, words: "the retry test flakes" },
    { type: "toast", text: "Started t2" },
    { type: "answerTool", line: "Started t2" },
  ]);
  assert.deepEqual(run(chip, { type: "cancel" }).effects, [{ type: "answerTool", line: TOOL_CANCELLED }]);
  assert.deepEqual(run(chip, { type: "ended" }).effects, [{ type: "answerTool", line: TOOL_CANCELLED }]);
});

test("a tool proposal over the menu replaces it, and over a chip is refused", () => {
  assert.equal(run(MENU, { type: "propose", task: PROPOSAL }).state.phase, "chip");
  const chip = run(MENU, { type: "pick", row: row("kind", "plan") }).state;
  const busy = run(chip, { type: "propose", task: PROPOSAL });
  assert.deepEqual(busy.state, chip, "the person's chip stays");
  assert.deepEqual(busy.effects, [{ type: "answerTool", line: TOOL_BUSY }]);
});

test("/mission-dispatch opens the menu at any point in the session, not only on a fresh start", () => {
  assert.deepEqual(run(HIDDEN, { type: "summon" }), { state: MENU, effects: [] });
  assert.deepEqual(run(initialState(true), { type: "summon" }).state, MENU, "a summon before the daemon answers draws the menu");
  assert.deepEqual(run({ phase: "menu", highlight: 3 }, { type: "summon" }).state, MENU, "a second summon starts the menu over");
  assert.deepEqual(run(HIDDEN, { type: "summon" }, { type: "registered", offered: false }, { type: "timedOut" }).state, MENU, "a late answer or the wait running out leaves a summoned menu up");
  assert.deepEqual(run(HIDDEN, { type: "summon" }, { type: "typed" }).state, HIDDEN, "the first character typed is Just chat, as on the first menu");
});

test("/mission-dispatch with a kind opens its menu chip, and its words go into the prompt to send", () => {
  const chip = { phase: "chip", origin: "menu", task: { kind: "bugfix", repo: null, afterWork: null, when: "now" }, picker: false };
  assert.deepEqual(run(HIDDEN, { type: "summon", kind: "bugfix" }), { state: chip, effects: [] });
  assert.deepEqual(run(MENU, { type: "summon", kind: "bugfix", words: " the retry test flakes " }), {
    state: chip,
    effects: [{ type: "fillPrompt", text: "the retry test flakes" }],
  });
  // The chip is a menu chip: Enter files what the prompt holds, as a picked row does.
  const filed = run(HIDDEN, { type: "summon", kind: "bugfix", words: "the retry test flakes" }, { type: "submit", words: "the retry test flakes" });
  assert.equal(filed.state.phase, "filing");
});

test("/mission-dispatch never replaces a chip or a filing in progress", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "plan") }).state;
  assert.deepEqual(run(chip, { type: "summon" }), { state: chip, effects: [] });
  assert.deepEqual(run(chip, { type: "summon", kind: "ship", words: "x" }), { state: chip, effects: [] });
  const filing = run(chip, { type: "submit", words: "plan it" }).state;
  assert.deepEqual(run(filing, { type: "summon" }), { state: filing, effects: [] });
});

test("the picker edits fields; a new kind resets After work; Esc closes the picker before the chip", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "bugfix") }, { type: "openPicker" }, { type: "edit", change: { afterWork: "wf-1" } }).state;
  assert.equal(chip.phase === "chip" && chip.task.afterWork, "wf-1");
  const rekinded = run(chip, { type: "edit", change: { kind: "ship" } }).state;
  assert.equal(rekinded.phase === "chip" && rekinded.task.afterWork, null);
  const same = run(chip, { type: "edit", change: { kind: "bugfix", when: "backlog" } }).state;
  assert.equal(same.phase === "chip" && same.task.afterWork, "wf-1", "the same kind keeps its pick");
  assert.equal(same.phase === "chip" && same.task.when, "backlog");
  assert.deepEqual(run(chip, { type: "submit", words: "x" }).effects, [], "Enter does not file while the picker is open");
  const closed = run(chip, { type: "cancel" }).state;
  assert.equal(closed.phase === "chip" && closed.picker, false);
  assert.deepEqual(run(closed, { type: "cancel" }).state, HIDDEN);
});

test("arrows and Enter belong to the menu only on an empty prompt; typing is Just chat", () => {
  assert.deepEqual(decideKey(MENU, { key: "down" }, ROWS), { event: { type: "arrow", delta: 1, rowCount: ROWS.length }, take: true, whenPromptEmpty: true });
  assert.deepEqual(decideKey({ phase: "menu", highlight: 2 }, { key: "return", action: "chat:submit" }, ROWS), { event: { type: "pick", row: ROWS[2]!, index: 2 }, take: true, whenPromptEmpty: true });
  assert.deepEqual(decideKey(MENU, { key: "h" }, ROWS), { event: { type: "typed" }, take: false }, "the letter still reaches the box");
  assert.deepEqual(decideKey({ phase: "waiting" }, { key: "h" }, ROWS), { event: { type: "typed" }, take: false });
  assert.deepEqual(decideKey(MENU, { key: "escape" }, ROWS), { event: { type: "cancel" }, take: true });
  assert.equal(decideKey(MENU, { key: "down", ctrl: true }, ROWS), null, "a modified key is never the launcher's");
  assert.equal(decideKey(HIDDEN, { key: "down" }, ROWS), null);
});

test("the chip takes Tab, Esc and Enter; filing swallows Enter", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "ship") }).state;
  assert.deepEqual(decideKey(chip, { key: "tab" }, ROWS), { event: { type: "openPicker" }, take: true });
  assert.equal(decideKey(chip, { key: "tab", shift: true }, ROWS), null);
  assert.deepEqual(decideKey(chip, { key: "escape" }, ROWS), { event: { type: "cancel" }, take: true });
  assert.deepEqual(decideKey(chip, { key: "return", action: "chat:submit" }, ROWS), { event: { type: "submit", words: "" }, take: true, withPromptText: true }, "a menu chip's Enter takes the box's text, so no prompt is submitted or dropped");
  assert.equal(decideKey(chip, { key: "return", action: "chat:newline" }, ROWS), null);
  assert.equal(decideKey(chip, { key: "return", shift: true, action: "chat:submit" }, ROWS), null);
  const proposed = run(HIDDEN, { type: "propose", task: PROPOSAL }).state;
  assert.deepEqual(decideKey(proposed, { key: "return", action: "chat:submit" }, ROWS), { event: { type: "submit", words: "" }, take: true });
  assert.equal(decideKey(proposed, { key: "return", action: "chat:newline" }, ROWS), null);
  const filing = run(chip, { type: "submit", words: "x" }).state;
  assert.deepEqual(decideKey(filing, { key: "return" }, ROWS), { event: null, take: true });
  assert.equal(chipOwnsKeys(chip), true);
  assert.equal(chipOwnsKeys(MENU), false);
});

test("Enter takes the box's text unless it holds a collapsed paste, which only the submission expands", () => {
  assert.equal(takesPromptText("the retry test flakes"), true);
  assert.equal(takesPromptText(""), true, "an empty box still takes Enter, to show the hint");
  assert.equal(takesPromptText("see [Pasted text #1 +40 lines]"), false);
});

test("Task details lifts only a plain-text draft out of the box, never one it could not write back", () => {
  assert.equal(canParkPrompt("the retry test flakes"), true);
  assert.equal(canParkPrompt(""), false, "an empty box has nothing to keep");
  assert.equal(canParkPrompt("see [Pasted text #1 +40 lines]"), false, "a collapsed paste is a reference");
  assert.equal(canParkPrompt("this screen [Image #2] breaks"), false, "so is an attached image");
});

test("events that do not apply leave the state alone", () => {
  for (const event of [{ type: "registered", offered: true }, { type: "arrow", delta: 1, rowCount: ROWS.length }, { type: "pick", row: row("chat") }, { type: "submit", words: "x" }, { type: "filed", line: "x" }, { type: "refused", line: "x" }, { type: "openPicker" }] as LauncherEvent[]) {
    assert.deepEqual(step(HIDDEN, event), { state: HIDDEN, effects: [] }, event.type);
  }
});

test("Esc on a chip picked from the menu goes back to that row with its choices kept", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "bugfix"), index: 1 }, { type: "edit", change: { repo: "/a/web", when: "backlog" } }).state;
  const back = run(chip, { type: "cancel" });
  assert.deepEqual(back.state, { phase: "menu", highlight: 1, kept: { kind: "bugfix", repo: "/a/web", afterWork: null, when: "backlog" } });
  assert.deepEqual(back.effects, []);
  const again = run(back.state, { type: "pick", row: row("kind", "bugfix"), index: 1 }).state;
  assert.equal(again.phase === "chip" && again.task.repo, "/a/web", "the same kind comes back as it was left");
  const other = run(back.state, { type: "pick", row: row("kind", "ship"), index: 0 }).state;
  assert.deepEqual(other.phase === "chip" && other.task, { kind: "ship", repo: "/a/web", afterWork: null, when: "backlog" }, "another kind keeps all but After work");
  assert.deepEqual(run(back.state, { type: "cancel" }).state, HIDDEN, "Esc at the menu still leaves");
  const summoned = run(HIDDEN, { type: "summon", kind: "plan" }).state;
  assert.deepEqual(run(summoned, { type: "cancel" }).state, HIDDEN, "a chip summoned by kind has no menu to go back to");
});

test("a refusal about the repository keeps the draft, and the retry updates it in place", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "ship"), index: 0 }).state;
  const refused = run(chip, { type: "submit", words: "add a flag" }, { type: "refused", line: "needs a repo", draftId: "d-1" }).state;
  assert.equal(refused.phase === "chip" && refused.draftId, "d-1");
  const retried = run(refused, { type: "edit", change: { repo: "web" } }, { type: "submit", words: "add a flag" });
  assert.deepEqual(retried.effects, [{ type: "clearPrompt", text: "add a flag" }, { type: "file", task: { kind: "ship", repo: "web", afterWork: null, when: "now" }, words: "add a flag", draftId: "d-1" }]);
  assert.deepEqual(run(refused, { type: "cancel" }).effects, [{ type: "dropDraft", draftId: "d-1" }], "going back drops the kept draft");
  assert.deepEqual(run(refused, { type: "ended" }).effects, [{ type: "dropDraft", draftId: "d-1" }]);
});

test("a Task details pane that could not open says so on the chip", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "ship") }, { type: "openPicker" }).state;
  const failed = run(chip, { type: "pickerFailed", line: "could not open" }).state;
  assert.equal(failed.phase === "chip" && failed.picker, false);
  assert.equal(failed.phase === "chip" && failed.error, "could not open");
  assert.deepEqual(run(HIDDEN, { type: "pickerFailed", line: "x" }).state, HIDDEN);
});
