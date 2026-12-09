// "Added by Mission Control" in the home conversation (src/modv2/hooks/launch-summary.ts): the line
// under a started task's receipt, where it says to read the sections, how long it waits for the
// worker's first turn, and the tool row's drawing. The engine wiring is in
// src/modv2/engine-tests/launcher.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchLaunchContext } from "../src/shared/home-dispatch.ts";
import type { DaemonResult } from "../src/mod/client.ts";
import { drawLaunchToolRow, homeSummaryLine, readHint, summaryBody, waitForLaunch } from "../src/modv2/hooks/launch-summary.ts";

const CONTEXT: HomeDispatchLaunchContext = {
  sessionId: "w",
  bytes: 120,
  sections: [
    { id: "instructions", label: "Standing instructions", token: "standing instructions", state: "sent", detail: "3 entries", bytes: 60, text: "Run the linter first.", format: "markdown", note: null },
    { id: "skill", label: "Task skill", token: "bugfix skill", state: "skipped", detail: "over the size limit", bytes: null, text: null, format: "markdown", note: "Too large to send." },
    { id: "context", label: "Task context", token: "task context", state: "absent", detail: "none", bytes: null, text: null, format: "markdown", note: null },
    { id: "contract", label: "Contract", token: "contract", state: "sent", detail: "bugfix", bytes: 60, text: "Reproduce, then fix.", format: "markdown", note: null },
  ],
};

test("the line names what was sent, problems first and marked, and leaves out what was absent", () => {
  assert.equal(summaryBody(CONTEXT), "! bugfix skill, standing instructions, contract");
  assert.equal(
    homeSummaryLine(CONTEXT, "ctrl+x 3 to read it in the pane"),
    "Added by Mission Control: ! bugfix skill, standing instructions, contract (ctrl+x 3 to read it in the pane)",
  );
  const bare = { ...CONTEXT, sections: [CONTEXT.sections[2]!] };
  assert.equal(summaryBody(bare), "nothing beyond your words");
});

test("the hint names the task's own chord, else the pane's, else the command", () => {
  assert.equal(readHint({ slot: "ctrl+x 3", pane: "ctrl+x i" }), "ctrl+x 3 to read it in the pane");
  assert.equal(readHint({ slot: null, pane: "ctrl+x i" }), "ctrl+x i, then the task, to read it in the pane");
  assert.equal(readHint({ slot: null, pane: null }), "/mission-control-inbox, then the task, to read it in the pane");
});

function reads(...answers: DaemonResult<HomeDispatchLaunchContext>[]) {
  let calls = 0;
  const slept: number[] = [];
  return {
    read: async () => answers[Math.min(calls++, answers.length - 1)]!,
    sleep: async (ms: number) => { slept.push(ms); },
    calls: () => calls,
    slept,
  };
}

const NOT_YET: DaemonResult<HomeDispatchLaunchContext> = { kind: "error", status: 409, message: "no live session for t1" };

test("the wait asks again while the task has no live session, then answers with what it read", async () => {
  const daemon = reads(NOT_YET, NOT_YET, { kind: "ok", value: CONTEXT });
  const context = await waitForLaunch(daemon.read, { sleep: daemon.sleep, current: () => true, waitMs: 10_000, pollMs: 2_000 });
  assert.equal(context, CONTEXT);
  assert.equal(daemon.calls(), 3);
  assert.deepEqual(daemon.slept, [2_000, 2_000]);
});

test("the wait gives up at its limit, on any other refusal, and when the session changes", async () => {
  const slow = reads(NOT_YET);
  assert.equal(await waitForLaunch(slow.read, { sleep: slow.sleep, current: () => true, waitMs: 6_000, pollMs: 2_000 }), null);
  assert.equal(slow.calls(), 4, "asked at 0, 2, 4 and 6 seconds");

  const refused = reads({ kind: "error", status: 403, message: "not yours" });
  assert.equal(await waitForLaunch(refused.read, { sleep: refused.sleep, current: () => true }), null);
  assert.equal(refused.calls(), 1, "a refusal is not asked again");

  let live = true;
  const swapped = reads(NOT_YET, { kind: "ok", value: CONTEXT });
  const ended = await waitForLaunch(swapped.read, { sleep: async () => { live = false; }, current: () => live });
  assert.equal(ended, null, "nothing is drawn for a session that has gone");
});

/** A recorder for the element factories: each call is a plain node. */
type Node = { type: string; props: Record<string, unknown> };
const UI = {
  Box: (props: Record<string, unknown>): Node => ({ type: "Box", props }),
  Text: (props: Record<string, unknown>): Node => ({ type: "Text", props }),
};
const texts = (node: unknown): string[] => {
  const out: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value === "string") return void out.push(value);
    if (value && typeof value === "object" && "props" in value) visit((value as Node).props.children);
  };
  visit(node);
  return out;
};

test("the tool row keeps the engine's receipt, adds the line, and opens every section only when expanded", () => {
  const receipt = UI.Text({ children: "Started: Fix a bug in mission-control." });
  assert.equal(drawLaunchToolRow(UI, receipt, "none", false), receipt, "a call that started nothing draws as the engine draws it");

  const waiting = texts(drawLaunchToolRow(UI, receipt, "waiting", true)).join("");
  assert.match(waiting, /Added by Mission Control: …/);

  const collapsed = texts(drawLaunchToolRow(UI, receipt, CONTEXT, false)).join("");
  assert.match(collapsed, /^Started: Fix a bug in mission-control\./);
  assert.match(collapsed, /Added by Mission Control: ! bugfix skill, standing instructions, contract/);
  assert.doesNotMatch(collapsed, /Run the linter first/, "the text waits for ctrl+o");

  const expanded = texts(drawLaunchToolRow(UI, receipt, CONTEXT, true)).join("\n");
  for (const text of ["Standing instructions", "Run the linter first.", "! Task skill", "Too large to send.", "Reproduce, then fix."]) {
    assert.ok(expanded.includes(text), text);
  }
});
