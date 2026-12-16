import assert from "node:assert/strict";
import test from "node:test";
import { launcherMenuRows, type LauncherMenuRow } from "../src/shared/launcher-menu.ts";
import {
  HIDDEN,
  chipOwnsKeys,
  initialState,
  decideKey,
  hasImageChip,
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

test("the first highlighted row is the first kind; Just chat closes the menu, a kind opens the step launcher", () => {
  assert.deepEqual(ROWS[0], row("kind", "ship"), "the menu opens on highlight 0: the first kind");
  assert.deepEqual(run(MENU, { type: "pick", row: row("chat") }), { state: HIDDEN, effects: [] });
  assert.deepEqual(run(MENU, { type: "pick", row: row("chat"), index: ROWS.length - 1 }), { state: HIDDEN, effects: [] }, "by its digit, the last row");
  assert.deepEqual(run(MENU, { type: "pick", row: row("kind", "scout"), index: 3 }).state, {
    phase: "steps", flow: { kind: "scout", at: "loading", facts: null, filter: "", from: 3 },
  });
});

test("a tool filing's receipt goes to Claude (the tool answers it) and a toast, not the conversation", () => {
  const done = run(HIDDEN, { type: "toolFiling", task: PROPOSAL }, { type: "filed", line: "Started" });
  assert.deepEqual(done, { state: HIDDEN, effects: [{ type: "toast", text: "Started" }] });
});

test("/mission-dispatch opens the menu at any point in the session, not only on a fresh start", () => {
  assert.deepEqual(run(HIDDEN, { type: "summon" }), { state: MENU, effects: [] });
  assert.deepEqual(run(initialState(true), { type: "summon" }).state, MENU, "a summon before the daemon answers draws the menu");
  assert.deepEqual(run({ phase: "menu", highlight: 3 }, { type: "summon" }).state, MENU, "a second summon starts the menu over");
  assert.deepEqual(run(HIDDEN, { type: "summon" }, { type: "registered", offered: false }, { type: "timedOut" }).state, MENU, "a late answer or the wait running out leaves a summoned menu up");
  assert.deepEqual(run(HIDDEN, { type: "summon" }, { type: "typed" }).state, HIDDEN, "the first character typed is Just chat, as on the first menu");
});

test("/mission-dispatch with a kind opens the step launcher with that kind chosen, and its words go into the prompt", () => {
  const opened = { phase: "steps", flow: { kind: "bugfix", at: "loading", facts: null, filter: "", from: 1 } };
  assert.deepEqual(run(HIDDEN, { type: "summon", kind: "bugfix" }), { state: opened, effects: [] });
  assert.deepEqual(run(MENU, { type: "summon", kind: "bugfix", words: " the retry test flakes " }), {
    state: opened,
    effects: [{ type: "fillPrompt", text: "the retry test flakes" }],
  });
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

test("Enter takes the box's text unless it holds a collapsed paste, which only the submission expands", () => {
  assert.equal(takesPromptText("the retry test flakes"), true);
  assert.equal(takesPromptText(""), true, "an empty box still takes Enter, to show the hint");
  assert.equal(takesPromptText("see [Pasted text #1 +40 lines]"), false);
});

test("a slash command in the box is never a description, so Enter goes on to the engine's command handling", () => {
  assert.equal(takesPromptText("/mission-dispatch bugfix flaky"), false);
  assert.equal(takesPromptText("  /clear"), false);
  assert.equal(takesPromptText("the / key is stuck"), true);
  assert.equal(takesPromptText("fix the retry test"), true);
});

test("a launcher summoned past the preview flag carries that on its task, and a plain summon never does", () => {
  const skipping = run(HIDDEN, { type: "summon", kind: "bugfix", skipsLauncherFlag: true }).state;
  assert.equal(skipping.phase === "steps" && skipping.flow.skipsLauncherFlag, true);
  const plain = run(HIDDEN, { type: "summon", kind: "bugfix" }).state;
  assert.equal(plain.phase === "steps" && plain.flow.skipsLauncherFlag, undefined);

  // Menu to steps, and Esc back to the menu and a second pick, keep it too.
  const menu = run(HIDDEN, { type: "summon", skipsLauncherFlag: true }).state;
  const row = launcherMenuRows().find((candidate) => candidate.id !== "chat")!;
  const steps = run(menu, { type: "pick", row, index: 0 }).state;
  assert.equal(steps.phase === "steps" && steps.flow.skipsLauncherFlag, true);
  const back = run(steps, { type: "flow", event: { type: "back" } }).state;
  assert.equal(back.phase === "menu" && back.skipsLauncherFlag, true);
  const again = run(back, { type: "pick", row, index: 0 }).state;
  assert.equal(again.phase === "steps" && again.flow.skipsLauncherFlag, true);

  // A launcher opened plainly after it does not inherit it.
  const fresh = run(run(HIDDEN, { type: "summon", skipsLauncherFlag: true }).state, { type: "ended" }).state;
  const next = run(fresh, { type: "summon", kind: "scout" }).state;
  assert.equal(next.phase === "steps" && next.flow.skipsLauncherFlag, undefined);
});

const TOOL_TASK: TaskProposal = { ...PROPOSAL };

test("a confirmed tool call goes straight to filing, and the wiring files it", () => {
  const { state } = run(MENU, { type: "toolFiling", task: TOOL_TASK });
  assert.deepEqual(state, { phase: "filing", origin: "tool", task: TOOL_TASK, words: "the retry test flakes" });
});

test("filing reports progress, and a tool filing's receipt is only a toast", () => {
  const filing = run(MENU, { type: "toolFiling", task: TOOL_TASK }).state;
  assert.deepEqual(run(filing, { type: "progress", line: "Starting" }).state, { ...filing, progress: "Starting" });
  const done = run(filing, { type: "filed", line: "Started: Fix" });
  assert.deepEqual(done.state, HIDDEN);
  assert.deepEqual(done.effects, [{ type: "toast", text: "Started: Fix" }]);
});

test("a tool filing's refusal leaves nothing behind and drops a kept draft", () => {
  const filing = run(MENU, { type: "toolFiling", task: TOOL_TASK }).state;
  const refused = run(filing, { type: "refused", line: "no", draftId: "d1" });
  assert.deepEqual(refused.state, HIDDEN);
  assert.deepEqual(refused.effects, [{ type: "dropDraft", draftId: "d1" }]);
});

test("a task being shaped or filed holds the keys, and a tool call or /mission-dispatch leaves it alone", () => {
  const filing = run(MENU, { type: "toolFiling", task: TOOL_TASK }).state;
  assert.equal(chipOwnsKeys(filing), true);
  assert.equal(chipOwnsKeys(MENU), false);
  assert.deepEqual(run(filing, { type: "toolFiling", task: TOOL_TASK }).state, filing);
  assert.deepEqual(run(filing, { type: "summon" }).state, filing);
  assert.deepEqual(decideKey(filing, { key: "return" }, ROWS), { event: null, take: true });
});

test("arrow keys move the highlight, wrapping, and Esc on the menu is plain chat", () => {
  const down = run(MENU, { type: "arrow", delta: -1, rowCount: ROWS.length }).state;
  assert.deepEqual(down, { phase: "menu", highlight: ROWS.length - 1 });
  assert.deepEqual(run(MENU, { type: "cancel" }).state, HIDDEN);
});

test("an attached image or a collapsed paste is not plain text a description can take", () => {
  assert.equal(hasImageChip("fix [Image #1] please"), true);
  assert.equal(hasImageChip("fix it"), false);
  assert.equal(takesPromptText("[Pasted text #1 +20 lines]"), false);
  assert.equal(takesPromptText("/clear"), false);
  assert.equal(takesPromptText("fix the retry test"), true);
});
