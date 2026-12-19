// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// The `get_launch_context` tool call's row as the engine draws it: every part one collapsed header line,
// every part in full when the row is expanded (Ctrl+O, `--verbose`), and Claude Code's own drawing whenever
// the result cannot be read. The pure drawing is covered by `test/modv2-launch-context-row.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const TOOL = "mcp__mission-control__get_launch_context";

const shaper = (id: string, outcome: string, over: Record<string, unknown> = {}) => ({
  id, label: id.toUpperCase(), stage: "context", origin: "registered", sha256: null, outcome, reason: null,
  durationMs: 10, entries: 1, bytes: 40, truncated: false, redacted: false, version: null, ...over,
});

const ANSWER = {
  task: { id: "t1", title: "Rework billing", callSign: "Quasar", kind: "ship", status: "running", repoName: "mission-control" },
  liveSession: false,
  notice: null,
  parts: ["contract", "shapers", "text"],
  launch: {
    sessionId: "w1", bytes: 4_400,
    sections: [{ id: "contract", label: "Mission Control", token: "contract", state: "sent", detail: "manifest · ship", bytes: 4_400, text: "## Task kind contract: Ship", format: "text", note: null }],
  },
  shapers: {
    available: true, reason: null,
    record: { state: "ok", at: 1, entries: 2, bytes: 240, durationMs: 1_300, truncated: false, limit: null },
    shapers: [shaper("guidance", "ok"), shaper("history", "ok"), shaper("tickets", "unavailable", { entries: 0, bytes: 0, reason: "No ticket source." })],
  },
  text: { available: true, reason: null, text: "## Task context\n\n### guidance: ADR\nBack off.", bytes: 42, note: null },
};

const ROW = {
  tool_use_id: "toolu_1", tool: TOOL, input: { task: "Quasar" },
  isRunning: false, isErrored: false, isInterrupted: false, isExpanded: false,
  output: JSON.stringify(ANSWER),
};
const toolRow = (surface: "terminal" | "desktop", props: Record<string, unknown> = {}) =>
  ({ plugin: "mission-controller", surface, component: "ToolUse", props: { ...ROW, ...props } }) as const;
const resultRow = (props: Record<string, unknown> = {}) =>
  ({ plugin: "mission-controller", surface: "terminal", component: "ToolResult", props: { tool_use_id: "toolu_1", tool: TOOL, isErrored: false, isExpanded: false, output: ROW.output, ...props } }) as const;

/** The engine beneath the mod; no daemon is needed, because the row is drawn from the result it carries. */
function world(on: On) {
  mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("session.id", () => ({ value: "s1" }));
  on("ui.panes", () => ({ value: [] }));
  on("session.turns", () => ({ value: 0 }));
  on("http.fetch", () => { throw new Error("connect ECONNREFUSED 127.0.0.1:7317"); });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
}

test("collapsed, each part is one header line and no part's body is drawn", async ($, on) => {
  world(on);
  const ui = await $.ui.mount(toolRow("terminal"));
  expect(await ui.find({ type: "Text", text: /Mission Control · launch context · Quasar/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /▸ Contract · manifest · ship · 4\.3 KB/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /▸ Shapers · 2 ran, 1 skipped/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /▸ Delivered text · 42 B/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /No ticket source/ })).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /Back off/ })).toBeUndefined();
  await ui.unmount();
});

test("expanded (Ctrl+O, --verbose), every part shows in full at once", async ($, on) => {
  world(on);
  const ui = await $.ui.mount(toolRow("terminal", { isExpanded: true }));
  expect(await ui.find({ type: "Text", text: /▾ Shapers · 2 ran, 1 skipped/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /No ticket source/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /## Task kind contract: Ship/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /### guidance: ADR\nBack off\./ })).toBeDefined();
  await ui.unmount();
});

test("where the surface takes clicks, a part opens on its own and the others stay collapsed", async ($, on) => {
  world(on);
  const ui = await $.ui.mount(toolRow("desktop"));
  // The desktop surface draws buttons: the toggle must exist, and pressing it opens that part alone.
  expect(await ui.find({ key: "toolu_1:shapers:toggle" })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /No ticket source/ })).toBeUndefined();
  await ui.press({ key: "toolu_1:shapers:toggle" });
  expect(await ui.find({ type: "Text", text: /▾ Shapers · 2 ran, 1 skipped/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /No ticket source/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Back off/ })).toBeUndefined();
  await ui.unmount();
});

test("a result that is not the daemon's answer falls back to Claude Code's own drawing", async ($, on) => {
  world(on);
  for (const output of ["not json at all", JSON.stringify({ unrelated: true }), undefined]) {
    const ui = await $.ui.mount(toolRow("terminal", { output }));
    expect(await ui.find({ type: "Text", text: /launch context/ })).toBeUndefined();
    expect(await ui.keepsBeneath()).toBe(true);
    await ui.unmount();
  }
});

test("a call still running, errored or interrupted, and another tool's row, are left to Claude Code", async ($, on) => {
  world(on);
  for (const props of [{ isRunning: true, output: undefined }, { isErrored: true }, { isInterrupted: true }, { tool: "mcp__mission-control__get_task" }]) {
    const ui = await $.ui.mount(toolRow("terminal", props));
    expect(await ui.find({ type: "Text", text: /launch context/ })).toBeUndefined();
    expect(await ui.keepsBeneath()).toBe(true);
    await ui.unmount();
  }
});

test("the result row under an answered call is drawn empty, so the JSON is not printed twice", async ($, on) => {
  world(on);
  const answered = await $.ui.mount(resultRow());
  expect(await answered.find({ type: "Text", text: /Rework billing/ })).toBeUndefined();
  expect(await answered.keepsBeneath()).toBe(false);
  await answered.unmount();

  for (const props of [{ output: "not json" }, { isErrored: true }]) {
    const kept = await $.ui.mount(resultRow(props));
    expect(await kept.keepsBeneath()).toBe(true);
    await kept.unmount();
  }
});
