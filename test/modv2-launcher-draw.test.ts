import assert from "node:assert/strict";
import test from "node:test";
import { launcherMenuRows } from "../src/shared/launcher-menu.ts";
import { MENU_TITLE, WORKING_STILL, drawMenu, drawProgress, type LauncherElements } from "../src/modv2/hooks/launcher-draw.ts";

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


test("a progress line sits behind Claude Code's working glyph, still where the surface cannot turn it", () => {
  const still = drawProgress(UI, "Checking trust…");
  assert.ok(texts(still).includes(" Checking trust…"));
  const glyph = walk(still).find((el) => el.props.key === "launcher:working")!;
  assert.deepEqual([glyph.type, glyph.props.color, glyph.props.children], ["Text", "claude", WORKING_STILL]);

  const turning = drawProgress({ ...UI, Client: record("Client") }, "Starting Fix a bug in mission-control…");
  const turned = walk(turning).find((el) => el.props.key === "launcher:working")!;
  assert.deepEqual([turned.type, turned.props.module], ["Client", "./working-glyph.js"]);
});
