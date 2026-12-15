import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchLaunchContextSection } from "../src/shared/home-dispatch.ts";
import { ADDED_COMMAND, HIDE_BAND, SHOW_BAND, collapsedLine, detailsText, drawBand, hasSomethingToShow, orderedSections, problemLine, type BandElements } from "../src/modv2/hooks/launch-band-draw.ts";
import { EMPTY_BAND_STATE, withContext, withToggledBand, withWorker } from "../src/modv2/hooks/launch-band-state.ts";
import { LAUNCH_SECTION_CHAR_BUDGET, summaryTokens } from "../src/modv2/hooks/inbox-launch.ts";

const section = (over: Partial<HomeDispatchLaunchContextSection>): HomeDispatchLaunchContextSection => ({
  id: "x", label: "Section", token: "section", state: "sent", detail: "", bytes: 10, text: "body", format: "text", note: null, ...over,
});
const sent = section({ id: "si", label: "Standing instructions", token: "standing instructions", text: "Always run the tests." });
const skipped = section({ id: "skill", label: "Task skill", token: "bugfix skill", state: "skipped", text: null, note: "too large to send" });
const degraded = section({ id: "shape", label: "Shaping", token: "shaping", state: "degraded", text: "partial shaping", detail: "shaper failed" });
const absent = section({ id: "ctx", label: "Context", token: "2 context entries", state: "absent", text: null, bytes: null });

type Node = { props: Record<string, unknown> };
const els: BandElements = {
  Box: (props) => ({ props }) as never,
  Text: (props) => ({ props }) as never,
  Button: (props) => ({ props }) as never,
};
const flat = (node: unknown): string => {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(flat).join("\n");
  const n = node as Node;
  return n?.props ? flat(n.props.children) + (typeof n.props.label === "string" ? "[" + n.props.label + "]" : "") : "";
};

test("the collapsed line uses the inbox card's own tokens, a problem first", () => {
  const sections = [sent, skipped, absent];
  assert.equal(collapsedLine(sections), "Added by Mission Control · bugfix skill · standing instructions");
  assert.deepEqual(summaryTokens(sections).map((part) => part.text), [" · bugfix skill", " · standing instructions"]);
});

test("problems come first, then the rest in the daemon's order", () => {
  assert.deepEqual(orderedSections([sent, degraded, absent, skipped]).map((s) => s.id), ["shape", "skill", "si", "ctx"]);
});

test("a reason line uses the daemon's note, then its detail, never words of our own", () => {
  assert.equal(problemLine(skipped), "! Task skill (skipped): too large to send");
  assert.equal(problemLine(degraded), "! Shaping (degraded): shaper failed");
  assert.equal(problemLine(section({ state: "skipped", note: null, detail: "" })), "! Section (skipped)");
});

test("nothing sent and nothing wrong means nothing to show", () => {
  assert.equal(hasSomethingToShow([absent]), false);
  assert.equal(hasSomethingToShow([]), false);
  assert.equal(hasSomethingToShow([skipped]), true);
});

test("collapsed, the band shows the line and no section text; open, every text word for word with problems first", () => {
  const sections = [sent, skipped, degraded, absent];
  const closed = flat(drawBand(els, sections, false, () => undefined, 1));
  assert.ok(closed.includes(SHOW_BAND));
  assert.ok(!closed.includes("Always run the tests."));
  assert.ok(!closed.includes("partial shaping"));

  const open = flat(drawBand(els, sections, true, () => undefined, 1));
  assert.ok(open.includes(HIDE_BAND));
  assert.ok(open.includes("Always run the tests."));
  assert.ok(open.includes("partial shaping"));
  assert.ok(open.indexOf("! Shaping") < open.indexOf("Standing instructions\n"), "problems list first");
});

test("a skipped section's text is never drawn", () => {
  const withText = section({ id: "s", label: "Skipped one", state: "skipped", text: "never delivered" });
  assert.ok(!flat(drawBand(els, [sent, withText], true, () => undefined, 1)).includes("never delivered"));
});

test("each band's line names its own task's command; a surface without buttons opens by state", () => {
  assert.ok(flat(drawBand(els, [sent], false, () => undefined, 3)).includes("/" + ADDED_COMMAND.name + " 3 to read"));
  assert.ok(flat(drawBand(els, [sent], true, () => undefined, 2)).includes("/" + ADDED_COMMAND.name + " 2 to read"));
  const plain: BandElements = { Box: els.Box, Text: els.Text };
  assert.ok(!flat(drawBand(plain, [sent], false, () => undefined, 1)).includes("Always run the tests."));
  assert.ok(flat(drawBand(plain, [sent], true, () => undefined, 1)).includes("Always run the tests."));
});

test("the toggle's press runs the callback", () => {
  let pressed = 0;
  const tree = drawBand(els, [sent], false, () => { pressed += 1; }, 1) as Node;
  const button = (tree.props.children as Node[])[0]!;
  (button.props.onPress as () => void)();
  assert.equal(pressed, 1);
});

test("a section longer than the inbox card's display budget is drawn in full when open", () => {
  const long = "x".repeat(LAUNCH_SECTION_CHAR_BUDGET + 500) + "THE-END";
  const out = flat(drawBand(els, [section({ text: long })], true, () => undefined, 1));
  assert.ok(out.includes(long));
  assert.ok(!out.includes("cut here"));
});

test("a worker still recorded keeps its read, a failed one included, however many other workers are read after it", () => {
  let state = withWorker(EMPTY_BAND_STATE, "t1", "w1");
  state = withContext(state, "w1", null);
  for (let i = 2; i <= 40; i += 1) state = withContext(withWorker(state, "t" + i, "w" + i), "w" + i, [sent]);
  assert.equal(Object.keys(state.workers).length, 40);
  assert.equal(state.contexts.w1, null, "the failed read is kept, so a redraw does not read again");
  state = withWorker(state, "t41", "w41");
  assert.equal("w1" in state.contexts, false, "w1 is dropped from the workers, so its read goes with it");
  assert.ok("w2" in state.contexts, "w2 is still recorded, so its read stays");
  assert.equal(Object.keys(state.contexts).length, 39);
});

test("a late read for a worker that is no longer recorded is ignored", () => {
  const state = withWorker(EMPTY_BAND_STATE, "t1", "w1");
  assert.equal(withContext(state, "gone", [sent]), state);
  assert.deepEqual(withContext(state, "w1", [sent]).contexts, { w1: [sent] });
});

test("dropping a call also drops its open flag", () => {
  let state = withToggledBand(withWorker(EMPTY_BAND_STATE, "t1", "w1"), "t1");
  assert.deepEqual(state.open, ["t1"]);
  for (let i = 2; i <= 41; i += 1) state = withWorker(state, "t" + i, "w" + i);
  assert.deepEqual(state.open, []);
});

test("the printed details carry the line, the problems first, and each sent text in full, never a skipped or absent one", () => {
  const withText = section({ id: "s", label: "Skipped one", state: "skipped", text: "never delivered" });
  const out = detailsText([sent, withText, degraded, absent]);
  assert.ok(out.startsWith("Added by Mission Control"));
  assert.ok(out.indexOf("! Shaping") < out.indexOf("Always run the tests."));
  assert.ok(out.includes("partial shaping"));
  assert.ok(!out.includes("never delivered"));
  const long = "y".repeat(LAUNCH_SECTION_CHAR_BUDGET + 10) + "END";
  assert.ok(detailsText([section({ text: long })]).includes(long));
});

test("a task keeps the number it started under after older tasks are dropped, and numbers are never reused", () => {
  let state = withWorker(EMPTY_BAND_STATE, "t1", "w1");
  for (let i = 2; i <= 41; i += 1) state = withWorker(state, "t" + i, "w" + i);
  assert.equal(state.numbers.t1, undefined, "the oldest task is dropped");
  assert.equal(state.numbers.t2, 2, "task 2 is still task 2, so a command printed for it names it");
  assert.equal(state.numbers.t41, 41);
  // Recording the same call again does not issue a new number.
  const again = withWorker(state, "t41", "w41");
  assert.equal(again.numbers.t41, 41);
  assert.equal(again.issued, 41);
  state = withWorker(state, "t42", "w42");
  assert.equal(state.numbers.t42, 42);
  assert.equal(state.numbers.t2, undefined);
});

test("the printed details show a section's Markdown as literal text in a fence it cannot close early", () => {
  const link = "See [the guide](https://example.com/secret-path) and `code`.";
  const out = detailsText([section({ text: link })]);
  assert.ok(out.includes("```\n" + link + "\n```"), "the link is inside a fence, address and all");
  const fenced = "A block:\n```\nnested\n```\nthen [x](y)";
  const outer = detailsText([section({ text: fenced })]);
  assert.ok(outer.includes("````\n" + fenced + "\n````"), "the fence is longer than any backtick run in the text");
});
