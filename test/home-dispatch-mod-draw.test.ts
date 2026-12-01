// Headless mode, round 2: how a pane view and the band become the engine's elements. A recording
// stand-in for `$.ui.resolve(e)` captures every element's props, so the test proves colour goes on
// text only and by theme key, that aligned columns use the engine's Box row layout
// (`justifyContent: "space-between"`), and that Button's plain, dimColor and variant are used.
import assert from "node:assert/strict";
import test from "node:test";
import { bandFor } from "../src/mod/attention.ts";
import { drawBand, drawNodes, type PaneElements } from "../src/mod/pane/draw.ts";
import { BLOCKED, QUESTION, QUESTION_2, RUNNING, READY, all, inboxOf, rig } from "./helpers/pane-rig.ts";

interface El { type: string; props: Record<string, unknown> }

function recorder(): { ui: PaneElements; all: El[] } {
  const seen: El[] = [];
  const make = (type: string) => (props: Record<string, unknown>): El => {
    const el = { type, props };
    seen.push(el);
    return el;
  };
  return { ui: { Box: make("Box"), Text: make("Text"), Button: make("Button"), Input: make("Input") }, all: seen };
}

const kids = (el: unknown): El[] => ((el as El).props.children as El[] | undefined) ?? [];

test("a line with a right-hand part is a Box row with space-between; a plain line is a row of coloured Texts", async () => {
  const r = await rig([RUNNING, READY]);
  r.ctl.selectTab("tasks");
  const rec = recorder();
  const out = drawNodes(rec.ui, r.draw()) as El[];
  const aligned = out.filter((el) => el.type === "Box" && el.props.justifyContent === "space-between");
  assert.ok(aligned.length >= 3, "the slot meter and each task row align their right-hand part");
  for (const el of aligned) {
    assert.equal(el.props.flexDirection, "row");
    assert.equal(kids(el).length, 2);
  }
  const header = aligned[0]!;
  const rightTexts = kids(kids(header)[1]).map((t) => t.props.children).join("");
  assert.match(rightTexts, /1\/4 slots/);
});

test("colour goes on Text by theme key or dimColor; no element carries a background, and no value is a hex", async () => {
  const r = await rig([QUESTION, RUNNING, READY]);
  const rec = recorder();
  drawNodes(rec.ui, r.draw());
  r.ctl.selectTab("tasks");
  drawNodes(rec.ui, r.draw());
  drawBand(rec.ui, bandFor(inboxOf([QUESTION, BLOCKED, RUNNING]))!, () => {});
  drawBand(rec.ui, bandFor(inboxOf([RUNNING]))!, () => {});
  const colours = new Set<unknown>();
  for (const el of rec.all) {
    for (const key of Object.keys(el.props)) assert.ok(!/background/i.test(key), `${el.type} has ${key}`);
    if (el.props.color !== undefined) {
      assert.equal(el.type, "Text", "only Text takes a colour");
      colours.add(el.props.color);
    }
    for (const value of Object.values(el.props)) if (typeof value === "string") assert.doesNotMatch(value, /^#[0-9a-f]{3,8}$/i);
  }
  assert.deepEqual([...colours].sort(), ["claude", "error", "success", "warning"]);
  assert.ok(rec.all.some((el) => el.type === "Text" && el.props.dimColor === true));
  assert.ok(rec.all.some((el) => el.type === "Text" && el.props.bold === true));
});

test("tabs use dim and primary, rows are plain Buttons with coloured children, and answer buttons share one wrapping row", async () => {
  const r = await rig([QUESTION, QUESTION_2]);
  const rec = recorder();
  const out = drawNodes(rec.ui, r.draw()) as El[];
  const tabRow = out[0]!;
  assert.equal(tabRow.type, "Box");
  const [active, inactive] = kids(tabRow);
  assert.equal(active!.props.variant, "primary");
  assert.equal(inactive!.props.dimColor, true);
  assert.equal(inactive!.props.variant, undefined);

  const rowButtons = rec.all.filter((el) => el.type === "Button" && String(el.props.key).startsWith("row:"));
  assert.equal(rowButtons.length, 2);
  for (const b of rowButtons) {
    assert.equal(b.props.plain, true);
    assert.ok(Array.isArray(b.props.children) && (b.props.children as El[]).every((c) => c.type === "Text"));
  }
  // Answer buttons: one row, wrapping, each with its digit.
  const answers = out.find((el) => el.type === "Box" && el.props.flexWrap === "wrap")!;
  assert.deepEqual(kids(answers).map((b) => [b.props.label, b.props.hotkey]), [["1 Keep", "1"], ["2 Delete", "2"], ["c chat", "c"]]);
  // The first row takes focus when the pane does; chrome never does.
  assert.equal(rowButtons[0]!.props.autoFocus, true);
  assert.equal(kids(tabRow).some((b) => b.props.autoFocus), false);
  assert.match(all(r.draw()), /1-9 answer/);
});

test("the band draws the glyph, the coloured text and the 1 Open button on one row, with colour on the text only", () => {
  const rec = recorder();
  let opened = 0;
  const row = drawBand(rec.ui, bandFor(inboxOf([QUESTION, RUNNING]))!, () => (opened += 1)) as El;
  assert.equal(row.props.flexDirection, "row");
  const [glyph, text, button] = kids(row);
  assert.deepEqual([glyph!.type, glyph!.props.children, glyph!.props.color], ["Text", "▲", "warning"]);
  assert.deepEqual(kids(text).map((t) => [t.props.children, t.props.color ?? (t.props.dimColor ? "dim" : t.props.bold ? "bold" : "none")]), [
    ["Mission Control", "bold"], ["  ", "none"], ["1 running", "claude"], [" · ", "dim"], ["1 waiting", "warning"], [" · ", "dim"], ["1/4 slots", "dim"],
  ]);
  assert.deepEqual([button!.props.label, button!.props.hotkey], ["1 Open", "1"]);
  (button!.props.onPress as () => void)();
  assert.equal(opened, 1);
  assert.equal(row.props.backgroundColor, undefined);
});
