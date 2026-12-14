import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchLaunchContextSection } from "../src/shared/home-dispatch.ts";
import { ADDED_COMMAND, HIDE_BAND, SHOW_BAND, collapsedLine, drawBand, hasSomethingToShow, orderedSections, problemLine, type BandElements } from "../src/modv2/hooks/launch-band-draw.ts";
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
  const closed = flat(drawBand(els, sections, false, () => undefined));
  assert.ok(closed.includes(SHOW_BAND));
  assert.ok(!closed.includes("Always run the tests."));
  assert.ok(!closed.includes("partial shaping"));

  const open = flat(drawBand(els, sections, true, () => undefined));
  assert.ok(open.includes(HIDE_BAND));
  assert.ok(open.includes("Always run the tests."));
  assert.ok(open.includes("partial shaping"));
  assert.ok(open.indexOf("! Shaping") < open.indexOf("Standing instructions\n"), "problems list first");
});

test("a skipped section's text is never drawn", () => {
  const withText = section({ id: "s", label: "Skipped one", state: "skipped", text: "never delivered" });
  assert.ok(!flat(drawBand(els, [sent, withText], true, () => undefined)).includes("never delivered"));
});

test("the collapsed line names the keyboard command, the open one does not, and a surface without buttons opens by state", () => {
  assert.ok(flat(drawBand(els, [sent], false, () => undefined)).includes("/" + ADDED_COMMAND.name + " to read"));
  assert.ok(!flat(drawBand(els, [sent], true, () => undefined)).includes(ADDED_COMMAND.name));
  const plain: BandElements = { Box: els.Box, Text: els.Text };
  assert.ok(!flat(drawBand(plain, [sent], false, () => undefined)).includes("Always run the tests."));
  assert.ok(flat(drawBand(plain, [sent], true, () => undefined)).includes("Always run the tests."));
});

test("the toggle's press runs the callback", () => {
  let pressed = 0;
  const tree = drawBand(els, [sent], false, () => { pressed += 1; }) as Node;
  const button = (tree.props.children as Node[])[0]!;
  (button.props.onPress as () => void)();
  assert.equal(pressed, 1);
});

test("a section longer than the inbox card's display budget is drawn in full when open", () => {
  const long = "x".repeat(LAUNCH_SECTION_CHAR_BUDGET + 500) + "THE-END";
  const out = flat(drawBand(els, [section({ text: long })], true, () => undefined));
  assert.ok(out.includes(long));
  assert.ok(!out.includes("cut here"));
});
