// The `get_launch_context` row as the mod draws it, and the words it shares with `mctl describe` and the
// MCP tool. The drawing is pure (the engine's elements are injected), so the collapsed row, the expanded
// row, the buttons and every fallback are checked here; the engine mounting them is covered by
// `src/modv2/engine-tests/launch-context-row.test.ts`.
import assert from "node:assert/strict";
import test from "node:test";
import { HomeDispatchTaskLaunchContextSchema, type HomeDispatchTaskLaunchContext } from "../src/shared/home-dispatch.ts";
import { launchContextAnswerText, launchPartViews, renderCandidatesText, renderLaunchContextText, shaperCountsWords } from "../src/shared/launch-context-view.ts";
import type { BandElements } from "../src/modv2/hooks/launch-band-draw.ts";
import { answerFrom, drawLaunchRow, headerLine, LAUNCH_CONTEXT_TOOL, partKey, titleLine } from "../src/modv2/hooks/launch-context-row-draw.ts";
import { emptiedResult, toggled, KEEP_OPEN } from "../src/modv2/hooks/launch-context-row-draw.ts";

const shaper = (id: string, outcome: string, over: Record<string, unknown> = {}) => ({
  id, label: id.toUpperCase(), stage: "context", origin: "registered", sha256: null, outcome, reason: null,
  durationMs: 10, entries: 1, bytes: 40, truncated: false, redacted: false, version: null, ...over,
});

const READ = HomeDispatchTaskLaunchContextSchema.parse({
  task: { id: "t1", title: "Rework billing", callSign: "Quasar", kind: "ship", status: "running", repoName: "mission-control" },
  liveSession: false,
  notice: null,
  parts: ["standing", "contract", "shapers", "skills", "after-work", "text"],
  launch: {
    sessionId: "w1", bytes: 4_400,
    sections: [
      { id: "standing", label: "Standing instructions", token: "standing instructions", state: "sent", detail: "system prompt", bytes: 21, text: "Never use an em dash.", format: "text", note: null },
      { id: "contract", label: "Mission Control", token: "contract", state: "sent", detail: "manifest · ship contract", bytes: 4_400, text: "## Task kind contract: Ship", format: "text", note: null },
    ],
  },
  shapers: {
    available: true, reason: null,
    record: { state: "ok", at: 1, entries: 2, bytes: 240, durationMs: 1_300, truncated: false, limit: null },
    shapers: [shaper("guidance", "ok"), shaper("history", "ok"), shaper("tickets", "unavailable", { entries: 0, bytes: 0, reason: "No ticket source." })],
  },
  skills: {
    available: true, reason: null,
    skills: [{ name: "lint-fix", lifecyclePoint: "task-start", reasonId: "ts", shaper: "guidance", repositories: [], state: "announced", verified: true, reason: null, routedBy: "GUIDANCE" }],
  },
  afterWork: { available: true, reason: null, skills: ["wrap-up"], prompt: null },
  text: { available: true, reason: null, text: "## Task context\n\n### guidance: ADR\nBack off.", bytes: 42, note: "Mission Control stores the delivered context as one section, so this text includes every shaper's entries." },
});

type Node = { props: Record<string, unknown> };
const els: BandElements = { Box: (props) => ({ props }) as never, Text: (props) => ({ props }) as never, Button: (props) => ({ props }) as never };
const withoutButtons: BandElements = { Box: els.Box, Text: els.Text };
const flat = (node: unknown): string => {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(flat).join("\n");
  const n = node as Node;
  return n?.props ? flat(n.props.children) : "";
};
const draw = (over: Partial<Parameters<typeof drawLaunchRow>[0]> = {}) =>
  drawLaunchRow({ els, answer: { kind: "read", read: READ }, isExpanded: false, open: new Set(), toolUseId: "tu1", onToggle: () => undefined, ...over });

// ---- the words ----

test("each part is one header line, in the words mctl describe prints", () => {
  const lines = launchPartViews(READ).map((view) => headerLine(view, false));
  assert.deepEqual(lines, [
    "▸ Standing · system prompt · 21 B",
    "▸ Contract · manifest · ship contract · 4.3 KB",
    "▸ Shapers · 2 ran, 1 skipped",
    "▸ Skills · 1 routed skill",
    "▸ After work · 1 skill · no prompt",
    "▸ Delivered text · 42 B",
  ]);
  assert.equal(shaperCountsWords([shaper("a", "ok"), shaper("b", "failed"), shaper("c", "degraded"), shaper("d", "timed_out")] as never), "1 ran, 1 degraded, 2 failed");
  assert.equal(titleLine({ kind: "read", read: READ }), "Mission Control · launch context · Quasar");
});

test("the plain text carries every part in full, the note beside the combined text, and nothing is split", () => {
  const text = renderLaunchContextText(READ).join("\n");
  assert.match(text, /^Rework billing "Quasar" {2}ship · running · mission-control/);
  assert.match(text, /\nShapers {2}2 ran, 1 skipped\n/);
  assert.match(text, /No ticket source\./);
  assert.match(text, /\nDelivered text {2}42 B\nMission Control stores the delivered context as one section, so this text includes every shaper's entries\.\n\n## Task context\n\n### guidance: ADR\nBack off\.$/);
});

test("Claude Code gets the daemon's JSON whole; another harness gets labelled text; the candidates are numbered", () => {
  const json = launchContextAnswerText(READ, "claude-code");
  assert.deepEqual(JSON.parse(json), JSON.parse(JSON.stringify(READ)));
  assert.match(launchContextAnswerText(READ, "codex-mcp-client"), /^Rework billing "Quasar"/);
  assert.match(launchContextAnswerText(READ, undefined), /\nShapers {2}2 ran, 1 skipped/);
  assert.equal(launchContextAnswerText({ not: "an answer" }, "pi"), JSON.stringify({ not: "an answer" }, null, 2), "an unknown shape is passed on, not dropped");
  const candidates = { reason: "missing" as const, finished: true, notice: "No task was named.", candidates: [
    { id: "a", title: "Old one", callSign: "Nova", kind: "ship", status: "done", repoName: "mc", launchedAt: 60_000, finished: true },
  ] };
  assert.deepEqual(renderCandidatesText(candidates), ["No task was named.", "1. Nova Old one  done · mc · finished · launched 1970-01-01 00:01 UTC  id a"]);
});

// ---- reading the row's result ----

test("the answer is read from a string, from content blocks or from { content }, and from nothing else", () => {
  const json = JSON.stringify(READ);
  assert.equal(answerFrom(json)?.kind, "read");
  assert.equal(answerFrom([{ type: "text", text: json }])?.kind, "read");
  assert.equal(answerFrom({ content: [{ type: "text", text: json }], isError: false })?.kind, "read");
  assert.equal(answerFrom(JSON.stringify({ reason: "missing", finished: false, notice: "n", candidates: [] }))?.kind, "candidates");
  for (const unreadable of [undefined, null, 7, "not json", "{}", JSON.stringify({ ...READ, parts: ["bogus"] }), [{ type: "image" }], { content: "x" }]) {
    assert.equal(answerFrom(unreadable), null, `falls back for ${JSON.stringify(unreadable)}`);
  }
});

// ---- the collapsed row ----

test("collapsed, every part is one header line and no part's body is drawn", () => {
  const text = flat(draw());
  assert.match(text, /Mission Control · launch context · Quasar/);
  for (const line of ["▸ Standing · system prompt · 21 B", "▸ Shapers · 2 ran, 1 skipped", "▸ Delivered text · 42 B"]) assert.ok(text.includes(line), line);
  assert.doesNotMatch(text, /Never use an em dash/);
  assert.doesNotMatch(text, /No ticket source/);
  assert.doesNotMatch(text, /Back off/);
});

test("each part expands where the surface takes clicks: a button opens that part alone", () => {
  const pressed: string[] = [];
  const tree = draw({ onToggle: (key) => pressed.push(key) }) as Node;
  const buttons: Node[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    const n = node as Node;
    if (!n?.props) return;
    if (typeof n.props.label === "string") buttons.push(n);
    walk(n.props.children);
  };
  walk(tree);
  assert.deepEqual(buttons.map((b) => b.props.label), ["Show Standing", "Show Contract", "Show Shapers", "Show Skills", "Show After work", "Show Delivered text"]);
  (buttons[2]!.props.onPress as () => void)();
  assert.deepEqual(pressed, [partKey("tu1", { part: "shapers" })]);

  const open = flat(draw({ open: new Set([partKey("tu1", { part: "shapers" })]) }));
  assert.match(open, /▾ Shapers · 2 ran, 1 skipped/);
  assert.match(open, /No ticket source\./, "the opened part, in full");
  assert.doesNotMatch(open, /Never use an em dash/, "the others stay collapsed");
});

test("a surface with no buttons keeps every part collapsed", () => {
  const text = flat(draw({ els: withoutButtons }));
  assert.match(text, /▸ Shapers/);
  assert.doesNotMatch(text, /No ticket source/);
});

// ---- the expanded row (Ctrl+O, --verbose) ----

test("expanded, every part shows in full at once and nothing needs a press", () => {
  const tree = draw({ isExpanded: true });
  const text = flat(tree);
  for (const line of ["▾ Standing · system prompt · 21 B", "▾ Shapers · 2 ran, 1 skipped", "▾ Delivered text · 42 B"]) assert.ok(text.includes(line), line);
  assert.match(text, /Never use an em dash\./);
  assert.match(text, /## Task kind contract: Ship/);
  assert.match(text, /No ticket source\./);
  assert.match(text, /Skills that chose the After work: wrap-up/);
  assert.match(text, /### guidance: ADR\nBack off\./);
  assert.ok(text.includes("Mission Control stores the delivered context as one section, so this text includes every shaper's entries."));
  const json = JSON.stringify(tree, (key, value) => (typeof value === "function" ? "fn" : value));
  assert.doesNotMatch(json, /"label":"Show/, "no toggle button on an expanded row");
});

test("the candidates row lists them and asks for no press", () => {
  const candidates = { reason: "ambiguous" as const, finished: false, notice: "2 tasks fit \"Pair\".", candidates: [
    { id: "x", title: "Newer", callSign: "Pair", kind: "ship", status: "running", repoName: "beta", launchedAt: 20_000, finished: false },
  ] };
  const text = flat(draw({ answer: { kind: "candidates", candidates } }));
  assert.match(text, /which of these tasks\?/);
  assert.match(text, /1\. Pair Newer {2}running · beta · launched/);
});

// ---- the fallbacks ----

test("the result row is emptied only when its answer was drawn above it", () => {
  const view = { tool: LAUNCH_CONTEXT_TOOL, isErrored: false, output: JSON.stringify(READ) };
  assert.ok(emptiedResult(els, view), "an answer the row above drew leaves no duplicate JSON under it");
  assert.equal(emptiedResult(els, { ...view, isErrored: true }), null, "an error keeps its text");
  assert.equal(emptiedResult(els, { ...view, output: "not json" }), null, "an unreadable result stays as Claude Code draws it");
  assert.equal(emptiedResult(els, { ...view, tool: "mcp__mission-control__get_task" }), null, "another tool's row is never touched");
  assert.equal(emptiedResult({ Box: () => { throw new Error("boom"); }, Text: els.Text }, view), null, "a failure draws nothing of ours");
});

test("opened parts are toggled and capped", () => {
  assert.deepEqual(toggled([], "a"), ["a"]);
  assert.deepEqual(toggled(["a", "b"], "a"), ["b"]);
  const many = Array.from({ length: KEEP_OPEN + 5 }, (_, i) => `k${i}`).reduce<string[]>((open, key) => toggled(open, key), []);
  assert.equal(many.length, KEEP_OPEN);
  assert.equal(many.at(-1), `k${KEEP_OPEN + 4}`);
});

test("a stored answer round-trips through the schema the row reads", () => {
  const roundTrip: HomeDispatchTaskLaunchContext = HomeDispatchTaskLaunchContextSchema.parse(JSON.parse(JSON.stringify(READ)));
  assert.deepEqual(roundTrip, READ);
});

test("a listed part whose data is absent draws a visible missing line, never nothing", () => {
  const { shapers: _dropped, ...without } = READ;
  const views = launchPartViews(without as HomeDispatchTaskLaunchContext);
  assert.equal(views.length, READ.parts.length, "every listed part has a view");
  const missing = views.find((v) => v.part === "shapers")!;
  assert.equal(missing.summary, "missing");
  assert.match(missing.lines[0]!, /lists shapers but carries no data/);
});
