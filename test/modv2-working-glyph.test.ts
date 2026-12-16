import assert from "node:assert/strict";
import test from "node:test";
import WorkingGlyph from "../src/modv2/hooks/working-glyph.ts";

/** A surface with a frame clock the test turns by hand. */
function surface(focused: boolean, reduced: boolean) {
  const ticks: (() => void)[] = [];
  const s = {
    state: undefined as number | undefined,
    isWindowFocused: focused,
    isMotionReduced: reduced,
    every: (_ms: number, fn: () => void) => void ticks.push(fn),
    setState: (next: number) => void (s.state = next),
    elements: { Text: (props: Record<string, unknown>) => props },
  };
  return { s, tick: () => ticks.forEach((fn) => fn()), ticks };
}

const draw = (s: ReturnType<typeof surface>["s"]) => WorkingGlyph({}, s as never) as unknown as { color: string; children: string };

test("The working glyph turns on its frame clock in the running colour, with one timer per instance", () => {
  const { s, tick, ticks } = surface(true, false);
  const first = draw(s);
  draw(s);
  assert.equal(ticks.length, 1, "a redraw starts no second timer");
  assert.equal(first.color, "claude");
  const seen = new Set([first.children]);
  for (let i = 0; i < 10; i++) {
    tick();
    seen.add(draw(s).children);
  }
  assert.ok(seen.size > 3, "it moves through several frames");
  assert.ok(seen.has("✻"));
});

test("The working glyph rests on ✻ when the window is unfocused or the person asked for less motion", () => {
  for (const [focused, reduced] of [[false, false], [true, true]] as const) {
    const { s, tick } = surface(focused, reduced);
    assert.equal(draw(s).children, "✻");
    tick();
    assert.equal(draw(s).children, "✻");
  }
});

test("Every frame of the working glyph is one cell wide, so a column holding it never changes width", async () => {
  const { cellWidth } = await import("../src/mod/pane/workflow-block.ts");
  const { s, tick } = surface(true, false);
  const frames = new Set<string>();
  for (let i = 0; i < 25; i++) {
    frames.add(draw(s).children);
    tick();
  }
  assert.ok(frames.size >= 6, "the whole turn was seen");
  for (const frame of frames) assert.equal(cellWidth(frame), 1, `frame ${frame} is one cell`);
  assert.equal(cellWidth("●"), 1, "the still glyph is one cell, so the static form keeps the same columns");
  assert.equal(cellWidth("✻"), 1);
});
