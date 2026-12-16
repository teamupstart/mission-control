import assert from "node:assert/strict";
import test from "node:test";
import { cellWidth, RUNNING_GLYPH, RUNNING_STILL, workflowLines } from "../src/mod/pane/workflow-block.ts";
import { span, spansText, type PaneSpan } from "../src/mod/pane/roles.ts";
import { drawInbox, type InboxElements } from "../src/modv2/hooks/inbox-draw.ts";
import WorkingGlyph from "../src/modv2/hooks/working-glyph.ts";

interface Drawn {
  type: string;
  props: Record<string, unknown>;
}
const record = (type: string) => (props: Record<string, unknown>): Drawn => ({ type, props });
const UI: InboxElements = { Box: record("Box"), Text: record("Text"), Button: record("Button"), Input: record("Input"), Link: record("Link"), Markdown: record("Markdown") };

const member = (name: string, tone: string) => ({ name, tone });
const item = {
  run: {
    slug: "no-mistakes-review",
    status: "running",
    stageIndex: 1,
    stages: [
      { label: "start", tone: "passed", members: [member("typecheck", "passed")] },
      { label: "review", tone: "running", members: [member("design", "running"), member("quality", "running"), member("security", "waiting"), member("lint", "passed"), member("tests", "skipped")] },
      { label: "merge", tone: "waiting", members: [member("merge", "waiting")] },
    ],
  },
} as never;

/** Every element in a tree, depth first. */
function walk(node: unknown): Drawn[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(walk);
  const drawn = node as Drawn;
  return [drawn, ...walk(drawn.props.children)];
}

/**
 * A drawn row's width in cells at one frame: its text segments measured as drawn, plus, for each glyph
 * slot, the width the layout reserves (the slot Box's own `width`), never the glyph's character. The
 * frame is checked to fit that slot, so a glyph wider than its slot fails here instead of shifting a column.
 */
function rowWidth(row: Drawn, frame: string): number {
  let total = 0;
  for (const child of row.props.children as Drawn[]) {
    if (walk(child).some((el) => el.type === "Client")) {
      const slot = child.props.width as number;
      assert.equal(child.props.flexShrink, 0, "a glyph slot never shrinks");
      assert.ok(cellWidth(frame) <= slot, `frame ${frame} fits its ${slot}-cell slot`);
      total += slot;
    } else {
      total += cellWidth(walk(child).flatMap((el) => (typeof el.props.children === "string" ? [el.props.children] : [])).join(""));
    }
  }
  return total;
}

function surface() {
  const ticks: (() => void)[] = [];
  const s = {
    state: undefined as number | undefined,
    isWindowFocused: true,
    isMotionReduced: false,
    every: (_ms: number, fn: () => void) => void ticks.push(fn),
    setState: (next: number) => void (s.state = next),
    elements: { Text: (props: Record<string, unknown>) => props },
  };
  return { s, tick: () => ticks.forEach((fn) => fn()) };
}

test("The stage block's running stage header and running members each turn, and the widths hold on every frame", () => {
  const lines = workflowLines(item, 96, 100);
  const card = {
    kind: "card" as const,
    card: { key: "session:a", label: "a", heading: [span("● a", "strong")], lines, attention: false, follow: { taskId: "a", title: "a" } },
    press: null,
  };
  const drawn = drawInbox({ ...UI, Client: record("Client") }, [card]);
  const rows = (walk(drawn).filter((el) => el.type === "Box" && el.props.flexDirection === "row") as Drawn[]).filter((el) => walk(el).some((c) => c.type === "Client"));
  const running = lines.flat().filter((part: PaneSpan) => part.text === RUNNING_GLYPH).length;
  assert.equal(running, 3, "the running stage's header and its two running members");
  assert.equal(walk(drawn).filter((el) => el.type === "Client").length, running);
  assert.ok(rows.length >= 2);

  // The static form of the same block: the pane's still glyph in the same cells.
  const stillLines = workflowLines(item, 96, 100, RUNNING_STILL);
  const stillWidths = stillLines.map((l) => cellWidth(spansText(l)));

  // Walk the glyph module through its whole turn and measure each row at every frame.
  const { s, tick } = surface();
  const frames: string[] = [];
  for (let i = 0; i < 12; i++) {
    frames.push((WorkingGlyph({}, s as never) as unknown as { children: string }).children);
    tick();
  }
  assert.ok(new Set(frames).size >= 6);
  const widthsAt = (frame: string): number[] => rows.map((row) => rowWidth(row, frame));
  const baseline = widthsAt(RUNNING_STILL);
  for (const frame of frames) assert.deepEqual(widthsAt(frame), baseline, `row widths at frame ${frame}`);
  // Every glyph slot is exactly one cell, as the still dot is, so the turning and static forms share columns.
  const slotWidths = rows.flatMap((row) => (row.props.children as Drawn[]).filter((c) => walk(c).some((el) => el.type === "Client")).map((c) => c.props.width));
  assert.equal(slotWidths.length, running);
  assert.ok(slotWidths.every((w) => w === 1));
  // And each glyph-carrying row is as wide as the pane's still row.
  for (const width of baseline) assert.ok(stillWidths.includes(width), `a drawn row of ${width} cells matches a still row`);
});

test("Running is told from queued without colour: the turning glyph and its rest frame are not the queued ring", () => {
  const stillRunning = workflowLines(item, 96, 100, RUNNING_STILL).flat().filter((p) => p.role === "running" && p.text === RUNNING_STILL);
  assert.equal(stillRunning.length, 3, "the running header and both running members keep a filled dot in the static form");
  const queued = workflowLines(item, 96, 100).flat().filter((p) => p.text === "○" && p.role === "meta");
  assert.ok(queued.length > 0, "queued stages and members keep the hollow ring");
  // The module's rest frame (unfocused or reduced motion) is a filled mark, never the ring.
  const { s } = surface();
  s.isMotionReduced = true;
  assert.equal((WorkingGlyph({}, s as never) as unknown as { children: string }).children, "✻");
});
