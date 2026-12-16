import assert from "node:assert/strict";
import test from "node:test";
import { launcherMenuRows } from "../src/shared/launcher-menu.ts";
import {
  CHIP_FILING,
  MENU_TITLE,
  WORKING_STILL,
  drawChip,
  drawMenu,
  filingSummary,
  type LauncherElements,
} from "../src/modv2/hooks/launcher-draw.ts";
import type { TaskProposal } from "../src/modv2/hooks/launcher-model.ts";
import { chipFactsFrom, receiptLine } from "../src/modv2/hooks/launcher-routes.ts";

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


test("the filing line names the kind and the repo, the session's own unless the task names one", () => {
  assert.equal(filingSummary(TASK, "mission-control"), "Fix a bug · mission-control");
  assert.equal(filingSummary(TASK, null), "Fix a bug · choose a repo");
  assert.equal(filingSummary({ ...TASK, repo: "/work/web/" }, "mission-control"), "Fix a bug · web");
});

test("a filing shows what was sent and its progress behind Claude Code's working glyph, with no key hint", () => {
  const sending = drawChip(UI, { phase: "filing", origin: "menu", task: TASK, words: "the retry test flakes" }, "mission-control");
  const lines = texts(sending);
  assert.ok(lines.includes(`  "the retry test flakes"`), "the prompt emptied, so the chip shows the description sent");
  assert.ok(lines.includes(` ${CHIP_FILING}`));
  assert.equal(lines.some((line) => line.includes("⏎")), false, "nothing to press while it files");
  const still = walk(sending).find((el) => el.props.key === "chip:working")!;
  assert.deepEqual([still.type, still.props.color, still.props.children], ["Text", "claude", WORKING_STILL], "without surface modules the glyph is drawn still");

  const turning = drawChip({ ...UI, Client: record("Client") }, { phase: "filing", origin: "menu", task: TASK, words: "x", progress: "Starting Fix a bug in mission-control…" }, "mission-control");
  const glyph = walk(turning).find((el) => el.props.key === "chip:working")!;
  assert.deepEqual([glyph.type, glyph.props.module], ["Client", "./working-glyph.js"]);
  assert.ok(texts(turning).includes(" Starting Fix a bug in mission-control…"));
  assert.equal(texts(turning).includes(` ${CHIP_FILING}`), false);

  const tool = drawChip(UI, { phase: "filing", origin: "tool", task: { ...TASK, words: "the retry test flakes" }, words: "the retry test flakes" }, "mission-control");
  assert.equal(texts(tool).filter((line) => line.includes("the retry test flakes")).length, 1, "a tool chip already shows its words once");
});

test("a tool filing shows Claude's title and the person's words above its progress, and no keys", () => {
  const task: TaskProposal = { ...TASK, title: "Fix flaky retry test", words: "the retry test flakes", context: "poller.ts\nline 40\n" };
  const tree = drawChip(UI, { phase: "filing", origin: "tool", task, words: "the retry test flakes", progress: "Starting \"Fix flaky retry test\"…" }, "mission-control");
  const lines = texts(tree);
  assert.ok(lines.includes("  Fix flaky retry test"));
  assert.ok(lines.includes('  "the retry test flakes"'));
  assert.ok(lines.includes(' Starting "Fix flaky retry test"…'));
  assert.equal(lines.some((line) => line.includes("context Claude added") || line.includes("⏎")), false, "the person already confirmed in the conversation");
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

