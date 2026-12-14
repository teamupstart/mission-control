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
  chordHint,
  NO_CONTROLS,
  describePrompt,
  drawChip,
  drawMenu,
  drawPicker,
  pickerFields,
  repoEntryFor,
  type LauncherElements,
} from "../src/modv2/hooks/launcher-draw.ts";
import { cycledValue, effectiveAgent, slotViews } from "../src/modv2/hooks/launcher-slots.ts";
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
  assert.equal(chipSummary(TASK, FACTS, "mission-control"), "Fix a bug · mission-control", "what runs after is a slot of its own");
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
  assert.deepEqual(inRepo.map((f) => f.key), ["kind", "when"], "Agent, Model and After work live on the chip, not in Task details");
  assert.deepEqual(inRepo.at(-1)?.options, WHEN_OPTIONS);
  const outside = pickerFields(TASK, { afterWork: [{ value: "none", label: "None" }], repos: [{ value: "/a/web", label: "web" }] }, kinds);
  assert.deepEqual(outside.map((f) => f.key), ["kind", "repo", "when"]);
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
  assert.deepEqual(facts, { afterWork: [{ value: "a", label: "A" }, { value: "b", label: "B" }], repos: [{ value: "/x/web", label: "web" }], loaded: true });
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
  assert.ok(texts(back).some((line) => line.endsWith("⏎ start now · ⇥ agent, model, after work · esc back")));
  const backLater = drawChip(UI, { phase: "chip", origin: "menu", task: { ...TASK, when: "backlog" }, picker: false, from: 1 }, FACTS, "mission-control");
  assert.ok(texts(backLater).some((line) => line.endsWith("⏎ save to backlog · ⇥ agent, model, after work · esc back")));
  assert.equal(CHIP_KEYS_NOW, "⏎ start now · ⇥ agent, model, after work · esc cancel");
  assert.equal(CHIP_KEYS_BACKLOG, "⏎ save to backlog · ⇥ agent, model, after work · esc cancel");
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

/** The text of one slot as drawn: its mark, label, arrows and value, in order. */
const slotText = (chip: unknown, slot: string): string => {
  const button = walk(chip).find((el) => el.props.key === `chip:slot:${slot}`)!;
  return texts(button).join("");
};

const AGENT_FACTS = {
  ...FACTS,
  loaded: true as const,
  agents: [
    { value: "claude" as const, label: "Claude Code", defaultModel: "Opus 5.5" },
    { value: "codex" as const, label: "Codex", defaultModel: "GPT-6.2 Sol" },
  ],
};

test("the chip shows Agent, Model and After work with their values, arrows and a hint naming Tab", () => {
  const chip = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false }, AGENT_FACTS, "mission-control");
  assert.equal(slotText(chip, "agent"), "  Agent < Claude Code >");
  assert.equal(slotText(chip, "model"), "  Model < Default (Opus 5.5) · 1 of 9 >");
  assert.equal(slotText(chip, "afterWork"), "  After work < Bug Fix Review >");
  assert.equal(slotText(chip, "more"), "  More >");
  assert.ok(texts(chip).some((line) => line.includes("⇥ agent, model, after work")), "the hint names Tab");
});

test("the slot row fills the banner's width and wraps instead of cutting a value", () => {
  const chip = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false }, AGENT_FACTS, "mission-control");
  const row = walk(chip).find((el) => el.props.key === "chip:slots")!;
  assert.equal(row.props.width, "100%");
  assert.equal(row.props.flexWrap, "wrap");
  const slot = walk(chip).find((el) => el.props.key === "chip:slot:agent:box")!;
  assert.equal(slot.props.flexShrink, 0, "a slot is never squeezed into truncating its value");
  assert.equal(walk(chip).some((el) => el.props.wrap === "truncate-end" && String(el.props.key).startsWith("chip:slot")), false);
});

test("a slot with one choice is dim plain text without arrows, and says why when it helps", () => {
  const one = { ...AGENT_FACTS, agents: [AGENT_FACTS.agents[0]!] };
  const chip = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false }, one, "mission-control");
  assert.equal(slotText(chip, "agent"), "  Agent Claude Code (Codex isn't available)");
  const value = walk(chip).find((el) => el.props.key === "chip:slot:agent:value")!;
  assert.equal(value.props.dimColor, true);
});

test("the focused slot is marked with a glyph and the hint names the arrows", () => {
  const focused = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false, focus: "agent" }, AGENT_FACTS, "mission-control");
  const mark = walk(focused).find((el) => el.props.key === "chip:slot:agent:mark")!;
  assert.equal(mark.props.children, "▸ ");
  assert.ok(texts(focused).some((line) => line.includes("←→ change")));
});

test("the chord line is in the hint only when a chord is bound, and names the keys as bound", () => {
  const bound = new Map([["mission-key-agent", "ctrl+x a"], ["mission-key-model", "ctrl+x m"], ["mission-key-after-work", "ctrl+x w"]]);
  assert.equal(chordHint(bound), "⌃x a agent · ⌃x m model · ⌃x w after work");
  assert.equal(chordHint(new Map()), null, "no chord bound, none named");
  const withKeys = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false }, AGENT_FACTS, "mission-control", null, { ...NO_CONTROLS, chords: chordHint(bound) });
  assert.ok(texts(withKeys).some((line) => line.includes("⌃x a agent")));
  const without = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false }, AGENT_FACTS, "mission-control");
  assert.equal(texts(without).some((line) => line.includes("⌃x")), false);
});

test("the open Model list marks the highlighted row and hands a pick back", () => {
  const picked: string[] = [];
  const chip = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false, focus: "model", modelList: 2 }, AGENT_FACTS, "mission-control", null, { ...NO_CONTROLS, onPickModel: (value) => picked.push(value) });
  const lit = walk(chip).find((el) => el.props.key === "chip:model:2:mark")!;
  assert.equal(lit.props.children, "  › ");
  (walk(chip).find((el) => el.props.key === "chip:model:1")!.props.onPress as () => void)();
  assert.deepEqual(picked, ["claude-fable-5-1"]);
  assert.ok(texts(chip).some((line) => line.includes("↑↓ choose · ⏎ pick · esc close")));
});

test("Task details opens on Repo after a refusal about it", () => {
  const kinds = [{ value: "bugfix", label: "Fix a bug" }];
  const fields = pickerFields(TASK, { ...FACTS, repos: [{ value: "/a/web", label: "web" }] }, kinds);
  const tree = drawPicker(UI, fields, () => undefined, null, "repo");
  const selects = walk(tree).filter((el) => el.type === "Select");
  assert.equal(selects.find((el) => el.props.key === "picker:repo")?.props.autoFocus, true);
  assert.equal(selects.find((el) => el.props.key === "picker:kind")?.props.autoFocus, undefined);
});

test("before the daemon names the agents, Model is unavailable until an agent is known, then cycles from the shipped catalog", () => {
  const unknown = slotViews(TASK, NO_FACTS);
  assert.equal(unknown.model.cycles, false, "no agent is known, so no catalog is guessed");
  assert.equal(unknown.model.shown, "Loading…");
  assert.equal(unknown.agent.cycles, false);
  const picked = slotViews({ ...TASK, agent: "codex" }, { ...NO_FACTS, loaded: true });
  assert.equal(picked.model.cycles, true, "a known agent needs no daemon answer: the catalog ships with the build");
  assert.equal(picked.model.position, 1);
  assert.equal(picked.model.choices[1]?.value, "gpt-6.2-astra");
});

test("clicking More opens Task details through the one opening path, not a bare focus change", () => {
  const events: string[] = [];
  const chip = drawChip(UI, { phase: "chip", origin: "menu", task: TASK, picker: false }, AGENT_FACTS, "mission-control", null, {
    ...NO_CONTROLS,
    onFocus: (target) => events.push(`focus:${target}`),
    onOpenMore: () => events.push("open"),
  });
  (walk(chip).find((el) => el.props.key === "chip:slot:more")!.props.onPress as () => void)();
  assert.deepEqual(events, ["open"]);
});

test("After work says it is loading until the daemon answers, and None only when the kind has no choice", () => {
  assert.equal(slotViews(TASK, NO_FACTS).afterWork.shown, "Loading…");
  assert.equal(slotViews(TASK, { afterWork: [], repos: [], loaded: true }).afterWork.shown, "None");
});

test("an untouched Agent is the kind's own, even when the chip does not offer it, and a key steps onto the first choice", () => {
  const piKind: ChipFacts = { ...AGENT_FACTS, kindAgent: "pi" };
  assert.equal(effectiveAgent(TASK, piKind), "pi");
  const view = slotViews(TASK, piKind).agent;
  assert.equal(view.shown, "Pi");
  assert.equal(cycledValue(view, 1), view.choices[0]!.value);
  assert.equal(effectiveAgent({ ...TASK, agent: "codex" }, piKind), "codex", "a picked agent wins");
});

test("a Pi-default task can switch to Claude Code when it is the only agent that can run", () => {
  const onlyClaude: ChipFacts = { ...AGENT_FACTS, kindAgent: "pi", agents: [AGENT_FACTS.agents[0]!] };
  const view = slotViews(TASK, onlyClaude).agent;
  assert.equal(view.cycles, true, "the one runnable alternative is reachable");
  assert.equal(cycledValue(view, 1), "claude");
  const claudeAlone: ChipFacts = { ...AGENT_FACTS, agents: [AGENT_FACTS.agents[0]!] };
  assert.equal(slotViews(TASK, claudeAlone).agent.cycles, false, "with nothing else to switch to the slot stays plain text");
});

test("Model is held, not cyclable and loading, while the facts for a new kind load, even though the draft keeps its Agent", () => {
  const view = slotViews({ ...TASK, agent: "codex" }, NO_FACTS).model;
  assert.equal(view.cycles, false);
  assert.equal(view.shown, "Loading…");
  assert.equal(cycledValue(view, 1), null);
  assert.equal(slotViews({ ...TASK, agent: "codex" }, { ...NO_FACTS, loaded: true }).model.cycles, true, "it frees once the daemon has answered");
});
