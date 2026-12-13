import assert from "node:assert/strict";
import test from "node:test";
import { launcherMenuRows, type LauncherMenuRow } from "../src/shared/launcher-menu.ts";
import {
  EMPTY_DESCRIPTION_HINT,
  HIDDEN,
  canParkPrompt,
  chipOwnsKeys,
  initialState,
  decideKey,
  NO_CHOICES,
  hasImageChip,
  openPickerPane,
  pickerBlockedByDraft,
  type PickerPaneActions,
  step,
  takesPromptText,
  type ChipChoices,
  type LauncherEvent,
  type LauncherState,
  type TaskProposal,
  kindEdit,
} from "../src/modv2/hooks/launcher-model.ts";
import type { SlotView } from "../src/modv2/hooks/launcher-slots.ts";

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

test("a confirmed tool call goes straight to filing: no chip waits on the person, and the wiring files it", () => {
  const filing = run(HIDDEN, { type: "toolFiling", task: PROPOSAL });
  assert.deepEqual(filing, { state: { phase: "filing", origin: "tool", task: PROPOSAL, words: "the retry test flakes" }, effects: [] });
  assert.deepEqual(run(MENU, { type: "toolFiling", task: PROPOSAL }).state.phase, "filing", "the person confirmed in the conversation, so it replaces a menu");
  const progressed = run(filing.state, { type: "progress", line: "Starting \"Fix flaky retry test\"…" }).state;
  assert.equal(progressed.phase === "filing" && progressed.progress, "Starting \"Fix flaky retry test\"…");
});

test("a tool filing's receipt goes to Claude (the tool answers it) and a toast, not the conversation", () => {
  const done = run(HIDDEN, { type: "toolFiling", task: PROPOSAL }, { type: "filed", line: "Started" });
  assert.deepEqual(done, { state: HIDDEN, effects: [{ type: "toast", text: "Started" }] });
});

test("a tool filing's refusal leaves no chip behind, and drops a draft kept for a chip retry", () => {
  const refused = run(HIDDEN, { type: "toolFiling", task: PROPOSAL }, { type: "refused", line: "unknown repository nope", draftId: "d-9" });
  assert.deepEqual(refused, { state: HIDDEN, effects: [{ type: "dropDraft", draftId: "d-9" }] });
  assert.deepEqual(run(HIDDEN, { type: "toolFiling", task: PROPOSAL }, { type: "refused", line: "no" }), { state: HIDDEN, effects: [] });
});

test("a refusal returns to the chip with the daemon's sentence and puts the words back", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "ship") }).state;
  const refused = run(chip, { type: "submit", words: "add a flag" }, { type: "refused", line: "unknown repository foo" });
  assert.deepEqual(refused.state, { phase: "chip", origin: "menu", task: { kind: "ship", repo: null, afterWork: null, when: "now" }, picker: false, error: "unknown repository foo" });
  assert.deepEqual(refused.effects.at(-1), { type: "fillPrompt", text: "add a flag" });
});

test("a confirmed tool call over the person's own chip or filing leaves it alone", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "plan") }).state;
  assert.deepEqual(run(chip, { type: "toolFiling", task: PROPOSAL }), { state: chip, effects: [] }, "the person's chip stays");
  const filing = run(chip, { type: "submit", words: "plan it" }).state;
  assert.deepEqual(run(filing, { type: "toolFiling", task: PROPOSAL }).state, filing);
  assert.deepEqual(run(run(HIDDEN, { type: "toolFiling", task: PROPOSAL }).state, { type: "ended" }), { state: HIDDEN, effects: [] }, "an ended session drops a tool filing; the tool call answers for itself");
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
  assert.deepEqual(decideKey(chip, { key: "tab" }, ROWS), { event: { type: "focus", target: "more" }, take: true }, "with no slot to cycle, Tab goes straight to More");
  assert.equal(decideKey(chip, { key: "tab", shift: true }, ROWS), null);
  assert.deepEqual(decideKey(chip, { key: "escape" }, ROWS), { event: { type: "cancel" }, take: true });
  assert.deepEqual(decideKey(chip, { key: "return", action: "chat:submit" }, ROWS), { event: { type: "submit", words: "" }, take: true, withPromptText: true }, "a menu chip's Enter takes the box's text, so no prompt is submitted or dropped");
  assert.equal(decideKey(chip, { key: "return", action: "chat:newline" }, ROWS), null);
  assert.equal(decideKey(chip, { key: "return", shift: true, action: "chat:submit" }, ROWS), null);
  const toolFiling = run(HIDDEN, { type: "toolFiling", task: PROPOSAL }).state;
  assert.deepEqual(decideKey(toolFiling, { key: "return" }, ROWS), { event: null, take: true }, "a tool filing swallows Enter as a menu filing does");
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

/** The pane's actions, each noting its call so the order is what is asserted. */
function paneActions(open: PickerPaneActions["open"]) {
  const calls: string[] = [];
  const actions: PickerPaneActions = {
    park: async () => void calls.push("park"),
    open: async () => {
      calls.push("open");
      return open();
    },
    unpark: async () => void calls.push("unpark"),
    fail: async () => void calls.push("fail"),
    log: (cause) => void calls.push("log:" + cause),
  };
  return { actions, calls };
}

test("a placed Task details pane keeps the description parked and reports nothing", async () => {
  const { actions, calls } = paneActions(async () => ({ isPlaced: true }));
  assert.equal(await openPickerPane(actions), true);
  assert.deepEqual(calls, ["park", "open"]);
});

test("a pane the engine will not place puts the description back, then tells the chip", async () => {
  const { actions, calls } = paneActions(async () => ({ isPlaced: false }));
  assert.equal(await openPickerPane(actions), false);
  assert.deepEqual(calls, ["park", "open", "unpark", "fail"]);
});

test("a pane the engine rejects is the same failure, with the cause for the debug log", async () => {
  const { actions, calls } = paneActions(async () => {
    throw new Error("no room for a pane");
  });
  assert.equal(await openPickerPane(actions), false);
  assert.deepEqual(calls, ["park", "open", "log:no room for a pane", "unpark", "fail"]);
});

test("arrow keys move the highlight and keep the choices Esc left on the menu", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "bugfix"), index: 1 }, { type: "edit", change: { repo: "/a/web", when: "backlog" } }).state;
  const back = run(chip, { type: "cancel" }).state;
  const moved = run(back, { type: "arrow", delta: 1, rowCount: 6 }, { type: "arrow", delta: -1, rowCount: 6 }).state;
  assert.deepEqual(moved, back, "down then up lands where it started, with the kept task");
  const down = run(back, { type: "arrow", delta: 1, rowCount: 6 }).state;
  assert.equal(down.phase === "menu" && down.highlight, 2);
  assert.deepEqual(down.phase === "menu" && down.kept, { kind: "bugfix", repo: "/a/web", afterWork: null, when: "backlog" });
});

test("a slash command in the box is never a description, so Enter goes on to the engine's command handling", () => {
  assert.equal(takesPromptText("/mission-dispatch bugfix flaky"), false);
  assert.equal(takesPromptText("  /clear"), false);
  assert.equal(takesPromptText("the / key is stuck"), true);
  assert.equal(takesPromptText("fix the retry test"), true);
});

test("an attached image is refused as a description, and is not a plain-text draft", () => {
  assert.equal(hasImageChip("see [Image #1] for the failure"), true);
  assert.equal(hasImageChip("no attachment here"), false);
  assert.equal(canParkPrompt("see [Image #1]"), false);
});

test("Task details cannot take the keyboard over a pasted block or an attached image, only over nothing or plain text", () => {
  assert.equal(pickerBlockedByDraft(""), false);
  assert.equal(pickerBlockedByDraft("the retry test flakes"), false);
  assert.equal(pickerBlockedByDraft("[Pasted text #1 +40 lines]"), true);
  assert.equal(pickerBlockedByDraft("see [Image #1]"), true);
});

test("Esc back from a chip remembers the description the box still holds, and arrows keep it", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "bugfix"), index: 1 }).state;
  const back = run(chip, { type: "cancel", draft: "the retry test flakes" }).state;
  const kept = { kind: "bugfix", repo: null, afterWork: null, when: "now" };
  assert.deepEqual(back, { phase: "menu", highlight: 1, kept, draft: "the retry test flakes" });
  const moved = run(back, { type: "arrow", delta: 1, rowCount: 6 }).state;
  assert.equal(moved.phase === "menu" && moved.draft, "the retry test flakes", "moving the highlight keeps the draft");
  assert.deepEqual(run(chip, { type: "cancel", draft: "" }).state, { phase: "menu", highlight: 1, kept }, "an empty box leaves nothing to remember");
});

test("a collapsed paste is cleared by what the box held, while the expanded text is what gets filed", () => {
  const chip = run(MENU, { type: "pick", row: row("kind", "bugfix"), index: 1 }).state;
  const collapsed = "[Pasted text #1 +40 lines]";
  const sent = run(chip, { type: "submit", words: "the whole pasted brief", composer: collapsed });
  assert.deepEqual(sent.effects[0], { type: "clearPrompt", text: collapsed });
  assert.equal(sent.effects[1]?.type === "file" && sent.effects[1].words, "the whole pasted brief");
  const filed = run(sent.state, { type: "filed", line: "Filed" });
  assert.deepEqual(filed.effects.find((e) => e.type === "clearPrompt"), { type: "clearPrompt", text: collapsed });
});

test("a launcher summoned past the preview flag carries that on its task, and a plain summon never does", () => {
  const skipping = run(HIDDEN, { type: "summon", kind: "bugfix", skipsLauncherFlag: true }).state;
  assert.equal(skipping.phase === "chip" && skipping.task.skipsLauncherFlag, true);
  const plain = run(HIDDEN, { type: "summon", kind: "bugfix" }).state;
  assert.equal(plain.phase === "chip" && plain.task.skipsLauncherFlag, undefined);

  // Menu to chip, chip to filing, and the file effect all keep it; Esc back to the menu and a second pick keep it too.
  const menu = run(HIDDEN, { type: "summon", skipsLauncherFlag: true }).state;
  const row = launcherMenuRows().find((candidate) => candidate.id !== "chat")!;
  const chip = run(menu, { type: "pick", row, index: 0 }).state;
  assert.equal(chip.phase === "chip" && chip.task.skipsLauncherFlag, true);
  const submitted = run(chip, { type: "submit", words: "fix it" });
  const file = submitted.effects.find((effect) => effect.type === "file");
  assert.equal(file?.type === "file" && file.task.skipsLauncherFlag, true);
  const back = run(chip, { type: "cancel" }).state;
  const again = run(back, { type: "pick", row, index: 0 }).state;
  assert.equal(again.phase === "chip" && again.task.skipsLauncherFlag, true);

  // A menu opened plainly after it does not inherit it.
  const fresh = run(run(HIDDEN, { type: "summon", skipsLauncherFlag: true }).state, { type: "ended" }).state;
  const next = run(fresh, { type: "summon", kind: "scout" }).state;
  assert.equal(next.phase === "chip" && next.task.skipsLauncherFlag, undefined);
});

// ---- the chip's Agent, Model and After work slots

const view = (slot: "agent" | "model" | "afterWork", values: string[], current: string): SlotView => ({
  slot, label: slot, choices: values.map((value) => ({ value, label: value })), current, shown: current, position: null, cycles: values.length > 1, reason: null,
});
const CHOICES: ChipChoices = { agent: view("agent", ["claude", "codex"], "claude"), model: view("model", ["", "m1", "m2"], ""), afterWork: view("afterWork", ["wf", "none"], "wf") };
const chipOf = (state: LauncherState) => state as Extract<LauncherState, { phase: "chip" }>;
const CHIP = run(MENU, { type: "pick", row: row("kind", "bugfix") }).state;
const keyOn = (state: LauncherState, key: string, choices = CHOICES) => decideKey(state, { key }, ROWS, choices);

test("Tab walks Agent, Model, After work, More, then back to the prompt", () => {
  let state = CHIP;
  const seen: string[] = [];
  for (let i = 0; i < 5; i++) {
    const decision = keyOn(state, "tab")!;
    assert.equal(decision.take, true);
    state = run(state, decision.event!).state;
    seen.push(chipOf(state).focus ?? "prompt");
  }
  assert.deepEqual(seen, ["agent", "model", "afterWork", "more", "prompt"]);
});

test("Tab and the chords skip a slot with one choice", () => {
  const single: ChipChoices = { ...CHOICES, agent: view("agent", ["claude"], "claude") };
  const first = keyOn(CHIP, "tab", single)!.event as { type: "focus"; target: string };
  assert.equal(first.target, "model", "Agent has one choice, so Tab starts at Model");
  const none: ChipChoices = { agent: single.agent, model: single.model, afterWork: view("afterWork", ["wf"], "wf") };
  assert.deepEqual(keyOn(run(CHIP, { type: "focus", target: "model" }).state, "tab", { ...none, model: view("model", ["", "m"], "") })!.event, { type: "focus", target: "more" });
});

test("left and right change the focused slot's value, wrapping, and leave the prompt alone", () => {
  const onAgent = run(CHIP, { type: "focus", target: "agent" }).state;
  assert.deepEqual(keyOn(onAgent, "right")!, { event: { type: "edit", change: { agent: "codex" } }, take: true });
  assert.deepEqual(keyOn(onAgent, "left")!.event, { type: "edit", change: { agent: "codex" } }, "wraps from the first to the last");
  const onModel = run(CHIP, { type: "focus", target: "model" }).state;
  assert.deepEqual(keyOn(onModel, "right")!.event, { type: "edit", change: { model: "m1", agent: "claude" } });
  const wrapped = { ...CHOICES, model: view("model", ["", "m1", "m2"], "m2") };
  assert.deepEqual(keyOn(onModel, "right", wrapped)!.event, { type: "edit", change: { model: null } }, "the last model wraps to Default");
  const onAfter = run(CHIP, { type: "focus", target: "afterWork" }).state;
  assert.deepEqual(keyOn(onAfter, "right")!.event, { type: "edit", change: { afterWork: "none" } });
  assert.equal(keyOn(CHIP, "right"), null, "with the keyboard in the prompt the arrows are the prompt's");
});

test("a character or Esc returns focus to the prompt and loses no text", () => {
  const onModel = run(CHIP, { type: "focus", target: "model" }).state;
  assert.deepEqual(keyOn(onModel, "x"), { event: { type: "focus", target: "prompt" }, take: false }, "the character goes on into the box");
  assert.deepEqual(keyOn(onModel, "backspace"), { event: { type: "focus", target: "prompt" }, take: false });
  assert.deepEqual(keyOn(onModel, "escape"), { event: { type: "focus", target: "prompt" }, take: true }, "Esc is taken: it does not cancel the chip");
  assert.equal(chipOf(run(onModel, { type: "focus", target: "prompt" }).state).focus, undefined);
});

test("Enter files the task from any slot except the Model slot, where it opens the list", () => {
  const submit = { event: { type: "submit", words: "" }, take: true, withPromptText: true };
  for (const target of ["agent", "afterWork", "more"] as const) {
    assert.deepEqual(decideKey(run(CHIP, { type: "focus", target }).state, { key: "return", action: "chat:submit" }, ROWS, CHOICES), submit, target);
  }
  const onModel = run(CHIP, { type: "focus", target: "model" }).state;
  assert.deepEqual(keyOn(onModel, "return"), { event: { type: "modelList", action: "open", highlight: 0 }, take: true });
  assert.deepEqual(keyOn(onModel, "down"), { event: { type: "modelList", action: "open", highlight: 0 }, take: true });
});

test("the Model list moves, picks and closes, returning focus to the slot", () => {
  const onModel = run(CHIP, { type: "focus", target: "model" }).state;
  const open = run(onModel, { type: "modelList", action: "open", highlight: 0 }).state;
  assert.equal(chipOf(open).modelList, 0);
  const down = run(open, keyOn(open, "down")!.event!).state;
  assert.equal(chipOf(down).modelList, 1);
  assert.equal(chipOf(run(down, { type: "modelList", action: "move", delta: -1, count: 3 }).state).modelList, 0);
  assert.equal(chipOf(run(open, { type: "modelList", action: "move", delta: -1, count: 3 }).state).modelList, 2, "wraps");
  const picked = keyOn(down, "return")!;
  assert.deepEqual(picked.event, { type: "edit", change: { model: "m1", agent: "claude" } });
  const after = chipOf(run(down, picked.event!).state);
  assert.equal(after.modelList, undefined, "a pick closes the list");
  assert.equal(after.focus, "model", "and focus stays on the slot");
  assert.equal(after.task.model, "m1");
  const closed = chipOf(run(down, keyOn(down, "escape")!.event!).state);
  assert.equal(closed.modelList, undefined);
  assert.equal(closed.focus, "model", "Esc closes the list and keeps the slot focused");
});

test("changing Agent resets Model to Default; changing the kind keeps both", () => {
  const set = run(CHIP, { type: "edit", change: { agent: "codex", model: "gpt-6.2-sol" } }).state;
  assert.equal(chipOf(set).task.model, "gpt-6.2-sol");
  const other = chipOf(run(set, { type: "edit", change: { agent: "claude" } }).state);
  assert.equal(other.task.agent, "claude");
  assert.equal(other.task.model, null, "a model belongs to its agent");
  const sameAgent = chipOf(run(set, { type: "edit", change: { agent: "codex" } }).state);
  assert.equal(sameAgent.task.model, "gpt-6.2-sol", "choosing the agent already standing changes nothing");
  const kind = chipOf(run(set, { type: "edit", change: { kind: "ship" } }).state);
  assert.equal(kind.task.agent, "codex");
  assert.equal(kind.task.model, "gpt-6.2-sol");
});

test("a new chip starts from the kind's defaults", () => {
  const used = run(CHIP, { type: "edit", change: { agent: "codex", model: "gpt-6.2-sol", afterWork: "none" } }).state;
  const filed = run(run(used, { type: "submit", words: "do it" }).state, { type: "filed", line: "Started." }).state;
  assert.equal(filed.phase, "hidden");
  const next = chipOf(run(filed, { type: "summon", kind: "bugfix" }).state);
  assert.equal(next.task.agent, undefined);
  assert.equal(next.task.model, undefined);
  assert.equal(next.task.afterWork, null);
});

test("a refusal about the repository opens Task details on it", () => {
  const filing = run(CHIP, { type: "submit", words: "do it" }).state;
  const refused = chipOf(run(filing, { type: "refused", line: "This task needs a repo.", draftId: "d", repo: true }).state);
  assert.equal(refused.picker, true);
  assert.equal(refused.pickerOn, "repo");
  const other = chipOf(run(filing, { type: "refused", line: "Mission Control is busy." }).state);
  assert.equal(other.picker, false);
  const closed = chipOf(run(refused as LauncherState, { type: "cancel" }).state);
  assert.equal(closed.picker, false);
  assert.equal(closed.pickerOn, undefined);
});

test("More opens Task details with the right arrow or Down", () => {
  const onMore = run(CHIP, { type: "focus", target: "more" }).state;
  assert.deepEqual(keyOn(onMore, "right")!.event, { type: "openPicker" });
  assert.deepEqual(keyOn(onMore, "down")!.event, { type: "openPicker" });
  assert.equal(chipOf(run(onMore, { type: "openPicker" }).state).picker, true);
});

test("a model picked on the kind's own agent pins that agent, so a kind change cannot move it to another", () => {
  const picked = keyOn(run(CHIP, { type: "focus", target: "model" }).state, "right")!.event!;
  assert.deepEqual(picked, { type: "edit", change: { model: "m1", agent: "claude" } }, "the agent shown is filed with its model");
  const withModel = chipOf(run(CHIP, picked).state);
  assert.equal(withModel.task.agent, "claude");
  assert.equal(withModel.task.model, "m1");
  const otherKind = chipOf(run(withModel as LauncherState, { type: "edit", change: { kind: "ship" } }).state);
  assert.equal(otherKind.task.agent, "claude", "the choice made stays on the agent it was made for");
  assert.equal(otherKind.task.model, "m1");
  const toDefault = keyOn(run(withModel as LauncherState, { type: "focus", target: "model" }).state, "right", { ...CHOICES, model: view("model", ["", "m1"], "m1") })!.event!;
  assert.deepEqual(toDefault, { type: "edit", change: { model: null } }, "Default pins nothing");
});

test("choosing another kind keeps the Agent and Model on show, so Enter files on what the person saw", () => {
  const task = { kind: "bugfix" as const, repo: null, afterWork: null, when: "now" as const };
  assert.deepEqual(kindEdit(task, "scout", "claude"), { kind: "scout", agent: "claude", model: null });
  assert.deepEqual(kindEdit({ ...task, model: "claude-sonnet-5-5" }, "scout", "claude"), { kind: "scout", agent: "claude", model: "claude-sonnet-5-5" });
  assert.deepEqual(kindEdit({ ...task, agent: "codex" }, "scout", "codex"), { kind: "scout" }, "an agent already picked stays through the plain edit");
  assert.deepEqual(kindEdit(task, "scout", "pi"), { kind: "scout" }, "the kind's own agent, when the chip does not offer it, is not pinned");
  assert.deepEqual(kindEdit(task, "bugfix", "claude"), { kind: "bugfix" }, "the same kind changes nothing");
  const state = step({ phase: "chip", origin: "menu", task: { ...task, model: "claude-sonnet-5-5" }, picker: true }, { type: "edit", change: kindEdit({ ...task, model: "claude-sonnet-5-5" }, "scout", "claude") }).state;
  assert.equal(state.phase === "chip" && state.task.model, "claude-sonnet-5-5", "the reducer's agent reset does not drop the model");
});

test("opening Task details closes the Model list, so Enter is not left promising a pick from it", () => {
  const task = { kind: "bugfix" as const, repo: null, afterWork: null, when: "now" as const };
  const open = step({ phase: "chip", origin: "menu", task, picker: false, focus: "model", modelList: 2 }, { type: "openPicker" }).state;
  assert.ok(open.phase === "chip" && open.picker && open.focus === "more");
  assert.equal(open.phase === "chip" && open.modelList, undefined);
});

test("Enter on a Model slot with no list to open is taken and files nothing", () => {
  const task = { kind: "bugfix" as const, repo: null, afterWork: null, when: "now" as const };
  const decision = decideKey({ phase: "chip", origin: "menu", task, picker: false, focus: "model" }, { key: "return", action: "chat:submit" }, ROWS, NO_CHOICES);
  assert.deepEqual(decision, { event: null, take: true });
});

test("Shift+Enter with the Model list open reaches the prompt as a newline and picks nothing", () => {
  const task = { kind: "bugfix" as const, repo: null, afterWork: null, when: "now" as const };
  const open = { phase: "chip" as const, origin: "menu" as const, task, picker: false, focus: "model" as const, modelList: 1 };
  const choices = { ...NO_CHOICES, model: { ...NO_CHOICES.model, cycles: true, current: "", choices: [{ value: "", label: "Default" }, { value: "m1", label: "M1" }] } };
  assert.deepEqual(decideKey(open, { key: "return", shift: true, action: "chat:newline" }, ROWS, choices), { event: { type: "focus", target: "prompt" }, take: false });
  assert.equal(decideKey(open, { key: "return", action: "chat:submit" }, ROWS, choices)?.event?.type, "edit", "plain Enter still picks");
});
