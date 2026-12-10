import assert from "node:assert/strict";
import test from "node:test";
import { launcherMenuRows } from "../src/shared/launcher-menu.ts";
import {
  CHIP_FILING,
  CHIP_KEYS_BACKLOG,
  CHIP_KEYS_NOW,
  MENU_TITLE,
  REPO_UNCHOSEN,
  WHEN_OPTIONS,
  WORKING_STILL,
  chipSummary,
  describePrompt,
  drawChip,
  drawMenu,
  PICKER_MIN_ROWS,
  drawPicker,
  modelChange,
  pickerRows,
  pickerFields,
  repoEntryFor,
  type LauncherElements,
} from "../src/modv2/hooks/launcher-draw.ts";
import type { TaskProposal } from "../src/modv2/hooks/launcher-model.ts";
import { NO_FACTS, chipFactsFrom, receiptLine, type ChipFacts } from "../src/modv2/hooks/launcher-routes.ts";

interface Drawn {
  type: string;
  props: Record<string, unknown>;
}
const record = (type: string) => (props: Record<string, unknown>): Drawn => ({ type, props });
const UI: LauncherElements = { Box: record("Box"), Text: record("Text"), Button: record("Button"), Select: record("Select"), Input: record("Input") };

function walk(node: unknown): Drawn[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(walk);
  const drawn = node as Drawn;
  return [drawn, ...walk(drawn.props.children)];
}
const texts = (node: unknown): string[] => walk(node).flatMap((el) => (el.type === "Text" && typeof el.props.children === "string" ? [el.props.children] : []));

const FACTS: ChipFacts = {
  afterWork: [{ value: "wf-bug", label: "Bug Fix Review" }, { value: "none", label: "None" }, { value: "wf-x", label: "Extra" }],
  repos: [],
  agents: [],
  models: [],
};
const TASK: TaskProposal = { kind: "bugfix", repo: null, afterWork: null, when: "now" };

test("the menu numbers its rows from 1, marks the highlight, and sets Just chat apart at the end", () => {
  const rows = launcherMenuRows();
  const tree = drawMenu(UI, rows, 1, () => undefined);
  const buttons = walk(tree).filter((el) => el.type === "Button");
  assert.deepEqual(buttons.map((b) => b.props.hotkey), rows.map((_, i) => String(i + 1)));
  assert.deepEqual(buttons.map((b) => b.props.key), ["launcher:kind:ship", "launcher:kind:bugfix", "launcher:kind:plan", "launcher:kind:scout", "launcher:kind:document", "launcher:chat"]);
  assert.ok(texts(tree).includes(MENU_TITLE));
  assert.equal(texts(buttons[1]).at(0), "› ", "the highlighted row carries the marker");
  assert.equal(texts(buttons[0]).at(0), "  ");
  const drawn = walk(tree).filter((el) => el.type === "Button" || (el.type === "Text" && typeof el.props.children === "string" && /^─+$/.test(el.props.children)));
  assert.deepEqual(drawn.slice(-2).map((el) => el.props.key), ["launcher:rule", "launcher:chat"], "the rule sits right above Just chat, the last row");
  assert.equal(drawn.filter((el) => el.props.key === "launcher:rule").length, 1);
});

test("pressing a row hands that row to the launcher", () => {
  const rows = launcherMenuRows();
  const picked: string[] = [];
  const tree = drawMenu(UI, rows, 0, (row) => picked.push(row.label));
  const scout = walk(tree).find((el) => el.props.key === "launcher:kind:scout")!;
  (scout.props.onPress as () => void)();
  assert.deepEqual(picked, ["Scout it out"]);
});

test("the chip says the kind, the repo and what runs after, and how Enter will file it", () => {
  assert.equal(chipSummary(TASK, FACTS, "mission-control"), "Fix a bug · mission-control · then Bug Fix Review");
  assert.equal(chipSummary({ ...TASK, afterWork: "none" }, FACTS, "mission-control"), "Fix a bug · mission-control", "None names no After work");
  assert.equal(chipSummary(TASK, NO_FACTS, null), "Fix a bug · choose a repo");
  const now = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false }, FACTS, "mission-control");
  assert.ok(texts(now).some((line) => line.endsWith(CHIP_KEYS_NOW)));
  const later = drawChip(UI, { phase: "chip", origin: "menu", task: { ...TASK, when: "backlog" }, picker: false }, FACTS, "mission-control");
  assert.ok(texts(later).some((line) => line.endsWith(CHIP_KEYS_BACKLOG)));
  const refused = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false, error: "unknown repository foo" }, FACTS, "mission-control");
  assert.ok(texts(refused).includes("  unknown repository foo"));
});

test("a filing shows what was sent and its progress behind Claude Code's working glyph, with no key hint", () => {
  const sending = drawChip(UI, { phase: "filing", origin: "menu", task: TASK, words: "the retry test flakes" }, FACTS, "mission-control");
  const lines = texts(sending);
  assert.ok(lines.includes(`  "the retry test flakes"`), "the prompt emptied, so the chip shows the description sent");
  assert.ok(lines.includes(` ${CHIP_FILING}`));
  assert.equal(lines.some((line) => line.includes("⏎")), false, "nothing to press while it files");
  const still = walk(sending).find((el) => el.props.key === "chip:working")!;
  assert.deepEqual([still.type, still.props.color, still.props.children], ["Text", "claude", WORKING_STILL], "without surface modules the glyph is drawn still");

  const turning = drawChip({ ...UI, Client: record("Client") }, { phase: "filing", origin: "menu", task: TASK, words: "x", progress: "Starting Fix a bug in mission-control…" }, FACTS, "mission-control");
  const glyph = walk(turning).find((el) => el.props.key === "chip:working")!;
  assert.deepEqual([glyph.type, glyph.props.module], ["Client", "./working-glyph.js"]);
  assert.ok(texts(turning).includes(" Starting Fix a bug in mission-control…"));
  assert.equal(texts(turning).includes(` ${CHIP_FILING}`), false);

  const tool = drawChip(UI, { phase: "filing", origin: "tool", task: { ...TASK, words: "the retry test flakes" }, words: "the retry test flakes" }, FACTS, "mission-control");
  assert.equal(texts(tool).filter((line) => line.includes("the retry test flakes")).length, 1, "a tool chip already shows its words once");
});

test("a tool filing shows Claude's title and the person's words above its progress, and no keys", () => {
  const task: TaskProposal = { ...TASK, title: "Fix flaky retry test", words: "the retry test flakes", context: "poller.ts\nline 40\n" };
  const tree = drawChip(UI, { phase: "filing", origin: "tool", task, words: "the retry test flakes", progress: "Starting \"Fix flaky retry test\"…" }, FACTS, "mission-control");
  const lines = texts(tree);
  assert.ok(lines.includes("  Fix flaky retry test"));
  assert.ok(lines.includes('  "the retry test flakes"'));
  assert.ok(lines.includes(' Starting "Fix flaky retry test"…'));
  assert.equal(lines.some((line) => line.includes("context Claude added") || line.includes("⏎")), false, "the person already confirmed in the conversation");
});

test("the picker lists only fields with a choice, and When always", () => {
  const kinds = [{ value: "ship", label: "Ship a change" }, { value: "bugfix", label: "Fix a bug" }];
  const inRepo = pickerFields(TASK, FACTS, kinds);
  assert.deepEqual(inRepo.map((f) => f.key), ["kind", "afterWork", "when"]);
  assert.equal(inRepo.find((f) => f.key === "afterWork")?.value, "wf-bug", "the default stands until changed");
  assert.deepEqual(inRepo.at(-1)?.options, WHEN_OPTIONS);
  const outside = pickerFields(TASK, { ...FACTS, afterWork: [{ value: "none", label: "None" }], repos: [{ value: "/a/web", label: "web" }] }, kinds);
  assert.deepEqual(outside.map((f) => f.key), ["kind", "repo", "when"], "one After work choice is no choice");
  const tree = drawPicker(UI, inRepo, () => undefined);
  const selects = walk(tree).filter((el) => el.type === "Select");
  assert.equal(selects[0]?.props.autoFocus, true, "the keyboard lands on the first field");
});

test("the picker hands a pick back by field", () => {
  const picked: string[] = [];
  const tree = drawPicker(UI, pickerFields(TASK, FACTS, [{ value: "bugfix", label: "Fix a bug" }]), (field, value) => picked.push(`${field}=${value}`));
  const when = walk(tree).find((el) => el.props.key === "picker:when")!;
  (when.props.onSelect as (v: string) => void)("backlog");
  assert.deepEqual(picked, ["when=backlog"]);
});

test("the daemon's question pages flatten into one list per field, without More or Other", () => {
  const facts = chipFactsFrom({
    questions: [
      { id: "after-work", header: "After work", question: "?", options: [{ value: "a", label: "A" }, { value: "more", label: "More..." }] },
      { id: "after-work", header: "After work", question: "?", options: [{ value: "b", label: "B" }] },
      { id: "repo", header: "Repo", question: "?", options: [{ value: "/x/web", label: "web" }, { value: "other", label: "Other" }] },
    ],
  });
  assert.deepEqual(facts, { afterWork: [{ value: "a", label: "A" }, { value: "b", label: "B" }], repos: [{ value: "/x/web", label: "web" }], agents: [], models: [] });
});

const HARNESS_FACTS: ChipFacts = {
  ...FACTS,
  agents: [{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }],
  models: [{ value: "default", label: "Default (Opus 5.5)" }, { value: "claude-sonnet-5-5", label: "Sonnet 5.5" }],
};

test("the agent and model choices are flattened from their pages like the rest", () => {
  const facts = chipFactsFrom({
    questions: [
      { id: "agent", header: "Agent", question: "?", options: [{ value: "codex", label: "Codex", description: "Default for Fix a bug" }, { value: "claude", label: "Claude Code" }] },
      { id: "model", header: "Model", question: "?", options: [{ value: "default", label: "Default" }, { value: "gpt-6.2-astra", label: "GPT-6.2 Astra" }, { value: "more", label: "More..." }] },
      { id: "model", header: "Model", question: "?", options: [{ value: "gpt-6.1", label: "GPT-6.1" }] },
    ],
  });
  assert.deepEqual(facts.agents, [{ value: "codex", label: "Codex" }, { value: "claude", label: "Claude Code" }]);
  assert.deepEqual(facts.models.map((o) => o.value), ["default", "gpt-6.2-astra", "gpt-6.1"]);
});

test("the chip names the agent and the model the task will run on", () => {
  assert.equal(chipSummary(TASK, HARNESS_FACTS, "mission-control"), "Fix a bug · mission-control · then Bug Fix Review · Claude Code · default model (Opus 5.5)", "the defaults read as such");
  assert.equal(chipSummary(TASK, { ...HARNESS_FACTS, models: [{ value: "default", label: "Default" }, { value: "claude-sonnet-5-5", label: "Sonnet 5.5" }] }, "mission-control"), "Fix a bug · mission-control · then Bug Fix Review · Claude Code · default model", "an unnamed default still says it is the model");
  assert.equal(chipSummary({ ...TASK, model: "claude-sonnet-5-5" }, HARNESS_FACTS, "mission-control"), "Fix a bug · mission-control · then Bug Fix Review · Claude Code · Sonnet 5.5");
  const codex: ChipFacts = { ...HARNESS_FACTS, models: [{ value: "default", label: "Default" }, { value: "gpt-6.2-astra", label: "GPT-6.2 Astra" }] };
  assert.equal(chipSummary({ ...TASK, agent: "codex", model: "gpt-6.2-astra" }, codex, "mission-control"), "Fix a bug · mission-control · then Bug Fix Review · Codex · GPT-6.2 Astra");
  assert.equal(chipSummary({ ...TASK, agent: "codex" }, { ...HARNESS_FACTS, models: [] }, "mission-control"), "Fix a bug · mission-control · then Bug Fix Review · Codex", "no model named while its list loads");
  assert.equal(chipSummary(TASK, FACTS, "mission-control"), "Fix a bug · mission-control · then Bug Fix Review", "nothing said before the daemon answers");
});

test("the chip's Tab hint names the agent and model it changes, once the daemon offers a choice", () => {
  const chip = (facts: ChipFacts, from?: number) => texts(drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false, from }, facts, "mission-control"));
  assert.ok(chip(HARNESS_FACTS).includes("  Describe the bug below · ⏎ start now · ⇥ agent, model & more · esc cancel"));
  assert.ok(chip(HARNESS_FACTS, 1).includes("  Describe the bug below · ⏎ start now · ⇥ agent, model & more · esc back"));
  const oneAgent: ChipFacts = { ...HARNESS_FACTS, agents: [{ value: "claude", label: "Claude Code" }] };
  assert.ok(chip(oneAgent).includes("  Describe the bug below · ⏎ start now · ⇥ model & more · esc cancel"), "one agent is no choice to name");
  assert.ok(chip(FACTS).includes(`  Describe the bug below · ${CHIP_KEYS_NOW}`), "before the daemon answers, Tab opens the details it has");
});

test("the picker offers Agent and Model after After work, with the defaults standing until changed", () => {
  const kinds = [{ value: "bugfix", label: "Fix a bug" }];
  const fields = pickerFields(TASK, HARNESS_FACTS, kinds);
  assert.deepEqual(fields.map((f) => f.key), ["kind", "afterWork", "agent", "model", "when"]);
  assert.equal(fields.find((f) => f.key === "agent")?.label, "Agent");
  assert.equal(fields.find((f) => f.key === "agent")?.value, "claude", "the kind's agent, listed first by the daemon");
  assert.equal(fields.find((f) => f.key === "model")?.value, "default");
  const pinned = pickerFields({ ...TASK, agent: "codex", model: "gpt-6.2-astra" }, HARNESS_FACTS, kinds);
  assert.equal(pinned.find((f) => f.key === "agent")?.value, "codex");
  assert.equal(pinned.find((f) => f.key === "model")?.value, "gpt-6.2-astra");
  const single = pickerFields(TASK, { ...HARNESS_FACTS, agents: [{ value: "claude", label: "Claude Code" }] }, kinds);
  assert.deepEqual(single.map((f) => f.key), ["kind", "afterWork", "model", "when"], "one agent is no choice");
  assert.deepEqual(pickerFields(TASK, FACTS, kinds).map((f) => f.key), ["kind", "afterWork", "when"], "nothing to choose before the daemon answers");
});

test("the receipt names the task by what it is, never by its id", () => {
  assert.equal(receiptLine(true, { kind: "bugfix", repoRoot: "/w/mission-control" }), "Started: Fix a bug in mission-control.");
  assert.equal(receiptLine(false, { kind: "scout", repoRoot: "/w/web/" }), "Saved to the backlog: Scout it out in web.");
  assert.equal(receiptLine(true, { title: "Fix flaky retry test", kind: "bugfix", repoRoot: "/w/mc" }), 'Started "Fix flaky retry test": Fix a bug in mc.');
});

test("a chip asks for its description in the kind's own words", () => {
  assert.equal(describePrompt("chat"), "Describe the task below");
  const menu = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false }, FACTS, "mission-control");
  assert.ok(texts(menu).includes(`  Describe the bug below · ${CHIP_KEYS_NOW}`));
});

test("a chip picked from the menu offers Esc as back", () => {
  const back = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false, from: 1 }, FACTS, "mission-control");
  assert.ok(texts(back).some((line) => line.endsWith(CHIP_KEYS_NOW.replace("esc cancel", "esc back"))));
});

test("outside a repository the picker offers a typed repo, and hands its text back as the repo", () => {
  assert.equal(repoEntryFor(TASK, FACTS, false), null, "inside a repository the daemon resolves it");
  assert.deepEqual(repoEntryFor(TASK, NO_FACTS, true), { label: "Repo", value: "" });
  const listed = { ...FACTS, repos: [{ value: "/a/web", label: "web" }] };
  assert.deepEqual(repoEntryFor({ ...TASK, repo: "/a/web" }, listed, true), { label: "Other repo", value: "" }, "a listed pick is not typed text");
  assert.deepEqual(repoEntryFor({ ...TASK, repo: "billing" }, listed, true), { label: "Other repo", value: "billing" });
  const picked: string[] = [];
  const fields = pickerFields(TASK, listed, [{ value: "bugfix", label: "Fix a bug" }]);
  const tree = drawPicker(UI, fields, (field, value) => picked.push(`${field}=${value}`), repoEntryFor(TASK, listed, true));
  const order = walk(tree).filter((el) => el.type === "Select" || el.type === "Input").map((el) => el.props.key);
  assert.deepEqual(order.slice(0, 3), ["picker:kind", "picker:repo", "picker:repo-text"], "the typed field follows the list");
  const input = walk(tree).find((el) => el.props.key === "picker:repo-text")!;
  (input.props.onSubmit as (v: string) => void)("  billing ");
  assert.deepEqual(picked, ["repo=billing"]);
});

test("with no repository chosen the Repo field says so, rather than showing the first one as chosen", () => {
  const listed = { ...FACTS, repos: [{ value: "/a/web", label: "web" }, { value: "/a/api", label: "api" }] };
  const kinds = [{ value: "bugfix", label: "Fix a bug" }];
  const unchosen = pickerFields(TASK, listed, kinds).find((f) => f.key === "repo")!;
  assert.equal(unchosen.value, REPO_UNCHOSEN.value);
  assert.deepEqual(unchosen.options, [REPO_UNCHOSEN, ...listed.repos], "every listed repository stays a pick, the first included");
  const chosen = pickerFields({ ...TASK, repo: "/a/web" }, listed, kinds).find((f) => f.key === "repo")!;
  assert.equal(chosen.value, "/a/web");
  assert.deepEqual(chosen.options, listed.repos, "once one is chosen there is nothing to say");
});

test("while Task details holds the description the chip quotes it, so the emptied prompt never reads as lost", () => {
  const kept = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: true }, FACTS, "mission-control", "the login button ignores a second click");
  assert.ok(texts(kept).includes('  "the login button ignores a second click"'));
  const plain = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false }, FACTS, "mission-control");
  assert.ok(!texts(plain).some((line) => line.startsWith('  "')), "nothing is quoted while the box holds the words");
});

test("a model is picked together with the agent the picker shows, so the two can never part", () => {
  assert.deepEqual(modelChange(TASK, HARNESS_FACTS, "claude-sonnet-5-5"), { agent: "claude", model: "claude-sonnet-5-5" }, "the shown default agent is pinned with it");
  assert.deepEqual(modelChange({ ...TASK, agent: "codex" }, HARNESS_FACTS, "gpt-6.2-astra"), { agent: "codex", model: "gpt-6.2-astra" });
  assert.deepEqual(modelChange({ ...TASK, model: "claude-sonnet-5-5" }, HARNESS_FACTS, "default"), { model: undefined }, "Default clears the pin and leaves the agent");
  assert.deepEqual(modelChange(TASK, { ...HARNESS_FACTS, agents: [] }, "claude-sonnet-5-5"), { model: "claude-sonnet-5-5" }, "no agent shown, none pinned");
});

test("Task details asks for room to open its longest list with every field still in view", () => {
  const kinds = [1, 2, 3, 4, 5].map((n) => ({ value: "k" + n, label: "Kind " + n }));
  const models = Array.from({ length: 12 }, (_, n) => ({ value: "m" + n, label: "Model " + n }));
  const fields = pickerFields(TASK, { ...HARNESS_FACTS, models }, kinds);
  // Five fields and the hint, plus a twelve-model list drawn as eight options and an "n more" row.
  assert.equal(pickerRows(fields, null), 5 + 1 + 8 + 1);
  assert.equal(pickerRows(fields, { label: "Other repo", value: "" }), 5 + 1 + 1 + 8 + 1, "the typed repo is one more row");
  const short = pickerFields(TASK, FACTS, kinds.slice(0, 2));
  assert.equal(pickerRows(short, null), PICKER_MIN_ROWS, "never smaller than before, so nothing that fit stops fitting");
});
