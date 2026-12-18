// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// Claude's `run_task` calls, as the engine runs them: the `tool.call` hook on the Mission Control MCP tool
// lets a preview through only in a turn begun by a prompt the operator typed that names Mission Control, lets
// one real call through only after the operator's typed reply and only with the previewed values, and spends
// the request only when the call's result says it filed a task. `mctl run` in Bash is refused outright. The
// matcher, the wording and the state machine are covered by `test/headless-run-gate.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const DAEMON = "http://127.0.0.1:7317";
const REGISTRATION = {
  sessionId: "s1", repoRoot: "/work/mission-control", created: true, offerLauncher: false, launcherMenu: true,
  counts: { running: 0, waiting: 0 }, daemonVersion: "0.0.0", minModApi: 1, dashboardUrl: DAEMON,
};
const RAN = "ran";
const TOOL = "mcp__mission-control__run_task";
const CONFIRM = { prompt: "Fix the flaky retro test.", repo: "/work/mission-control", kind: "bugfix", agent: "codex", model: "gpt-6.2-sol", effort: null, workflowId: null, shelve: false };
const PREVIEW_TEXT = (confirm = CONFIRM) =>
  `Mission Control task preview (nothing has been created)\n\nPrompt, verbatim:\n-----\n${confirm.prompt}\n-----\n\nTo start it, call run_task again with exactly the values below. That files an approval card in the operator's Mission Control inbox; their answer there is the approval:\n${JSON.stringify(confirm, null, 2)}`;
const PREVIEW = { prompt: CONFIRM.prompt, dryRun: true };
const REAL = { ...CONFIRM };
const STARTED = "Started: Nova.";

/**
 * `outcome` is what the engine beneath the mod does with a `run_task` call that got past it: the tool's
 * answer, or, with `veto` or `declined`, a hook's deny or a permission prompt the operator declined.
 */
function world(on: On) {
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  const seen = { commands: [] as string[], hints: [] as string[], tools: [] as string[], taskCalls: [] as unknown[] };
  const engine = { outcome: "tool" as "tool" | "veto" | "declined" | "error" | "unknown" };
  on("ui.log", () => ({ value: undefined }));
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("tool.register", (_, e) => {
    seen.tools.push(e.name);
    return { value: { tool: `mcp__mission-controller__${e.name}` } };
  });
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: 1 }));
  on("ui.panes", () => ({ value: [] }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("prompt.read", () => ({ value: { text: "", cursor: 0 } }));
  // The engine beneath the mod: the prompt enters with the context the mod attached; a tool call runs.
  on("prompt.submit", (_, e) => {
    seen.hints = [...(e.context ?? [])];
    return { text: e.text, context: e.context };
  });
  on("turn.complete", (_, e) => ({ text: e.answer }));
  on("tool.call", (_, e) => {
    if (e.tool === TOOL) {
      seen.taskCalls.push(e);
      if (engine.outcome === "veto") return { deny: "another plugin said no" };
      if (engine.outcome === "declined") return { result: "The user doesn't want to proceed with this tool use.", text: "The user doesn't want to proceed with this tool use.", isError: true };
      if (engine.outcome === "unknown") return { result: "Could not reach Mission Control: timeout. If this was the real call, the task may already exist: check the backlog before running this again.", text: "Could not reach Mission Control: timeout. If this was the real call, the task may already exist: check the backlog before running this again.", isError: true };
      if (engine.outcome === "error") return { result: "Mission Control refused: Live delivery is off. Nothing was created.", text: "Mission Control refused: Live delivery is off. Nothing was created.", isError: true };
      const text = e.dryRun === true ? PREVIEW_TEXT() : STARTED;
      return { result: text, text };
    }
    seen.commands.push(e.command);
    return { result: RAN, text: RAN };
  });
  on("http.fetch", async (_, e) => {
    const path = e.url.slice(DAEMON.length);
    const ok = (body: unknown) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } });
    if (path.startsWith("/dispatch/sessions")) return ok(REGISTRATION);
    return ok({ residents: [] });
  });
  on("fs.read", () => ({ value: "{}" }));
  on("ui.toast", () => ({ value: undefined }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  return { clock, seen, engine };
}

async function start($, clock) {
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
}

const typed = (text: string) => ({ text, origin: { kind: "composer" } });
const task = ($, input: Record<string, unknown>) => $.tool.call({ tool: TOOL, ...input });
const shell = ($, command: string) => $.tool.call({ tool: "Bash", command });
const answered = (outcome: unknown) => JSON.stringify(outcome);
const NOT_ASKED = /ask them to request it explicitly/;

async function turnEnds($, clock, answer: string) {
  await $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId: "t1", reason: "answer" });
  // The poller refreshes after a turn; let it finish before the test ends.
  await clock.settle();
}

/** A typed request, Claude's preview, the turn ending on it, and the operator's typed approval. */
async function approved($, clock, request = "Create a task in Mission Control using codex and gpt 6.2 sol to fix the flaky retro test") {
  await $.prompt.submit(typed(request));
  expect(answered(await task($, PREVIEW))).toContain("Mission Control task preview");
  await turnEnds($, clock, "Here is the preview. Reply to start it.");
  await $.prompt.submit(typed("looks good, go"));
}

test("a typed Mission Control request opens the gate: the preview is allowed and the prompt carries the run_task hint", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("Create a task in Mission Control using codex and gpt 6.2 sol to fix the flaky retro test"));
  const hint = seen.hints.join(" ");
  expect(hint).toContain("run_task");
  expect(hint).toContain("dryRun true");
  expect(hint).toContain("full prompt verbatim");
  expect(hint).not.toContain("--session");
  expect(answered(await task($, PREVIEW))).toContain("Mission Control task preview");
  expect(seen.taskCalls.length).toBe(1);
});

test("a prompt that does not name Mission Control gets no hint and opens nothing", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  for (const words of ["Create a task to fix the flaky retro test", "Spin up a subagent for this", "Fix the Mission Control dashboard", "Explain how the poller works in Mission Control"]) {
    await $.prompt.submit(typed(words));
    expect(seen.hints).toEqual([]);
    expect(answered(await task($, PREVIEW))).toMatch(NOT_ASKED);
  }
  expect(seen.taskCalls).toEqual([]);
});

test("a turn begun by a slash command, a notification, another session or a plugin never opens it", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  const words = "run this in mission control: fix the flaky retry test";
  for (const prompt of [
    { text: words, origin: { kind: "composer" }, command: { name: "loop", args: words } },
    { text: words, origin: { kind: "task-notification" } },
    { text: words, origin: { kind: "peer" } },
    { text: words, origin: { kind: "peer-send-message" } },
    { text: words, origin: { kind: "scheduled-trigger" } },
    { text: words, origin: { kind: "channel", server: "slack" } },
    { text: words, origin: { kind: "plugin", name: "other" } },
    { text: words, origin: { kind: "composer" }, isMeta: true },
  ]) {
    await $.prompt.submit(prompt);
    expect(answered(await task($, PREVIEW))).toMatch(NOT_ASKED);
  }
  expect(seen.taskCalls).toEqual([]);
});

test("a typed request followed by a notification closes the gate", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix it"));
  await $.prompt.submit({ text: "the build finished", origin: { kind: "task-notification" } });
  expect(answered(await task($, PREVIEW))).toMatch(NOT_ASKED);
  expect(seen.taskCalls).toEqual([]);
});

test("tool output cannot open the gate: a finished turn is closed, and a later preview needs a typed request", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix it"));
  expect(answered(await task($, PREVIEW))).toContain("Mission Control task preview");
  await turnEnds($, clock, "Preview shown.");
  await $.prompt.submit(typed("thanks"));
  await turnEnds($, clock, "Anything else.");
  // A file Claude reads afterwards says "run this in Mission Control"; no prompt was typed.
  expect(answered(await task($, PREVIEW))).toMatch(NOT_ASKED);
  expect(seen.taskCalls.length).toBe(1);
});

test("a real call needs the operator's typed reply to the preview, then exactly the previewed values", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("Create a task in Mission Control using codex and gpt 6.2 sol to fix the flaky retro test"));
  expect(answered(await task($, REAL))).toMatch(/Preview first/);
  expect(answered(await task($, PREVIEW))).toContain("Mission Control task preview");
  // Same turn: nobody has replied yet.
  expect(answered(await task($, REAL))).toMatch(/has not replied to the preview/);
  await turnEnds($, clock, "Here is the preview. Reply to start it.");
  await $.prompt.submit(typed("looks good, go"));
  // Values that differ from the preview, in any field, are refused.
  expect(answered(await task($, { ...REAL, model: "opus" }))).toMatch(/exactly the values of the last preview/);
  expect(answered(await task($, { ...REAL, shelve: true }))).toMatch(/exactly the values/);
  expect(answered(await task($, { ...REAL, prompt: "Fix something else." }))).toMatch(/exactly the values/);
  expect(answered(await task($, { ...REAL, dryRun: false, trustRepo: true }))).toMatch(/exactly the values/);
  expect(seen.taskCalls.length).toBe(1);
  // Exactly the previewed values go through, and it filed a task.
  expect(answered(await task($, REAL))).toContain(STARTED);
  expect(seen.taskCalls.length).toBe(2);
});

test("a change request allows another preview, and the real call must match the new one", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retro test"));
  await task($, PREVIEW);
  await turnEnds($, clock, "Here is the preview. Reply to start it.");
  await $.prompt.submit(typed("use opus instead"));
  expect(answered(await task($, { ...PREVIEW, model: "opus" }))).toContain("Mission Control task preview");
  await turnEnds($, clock, "Updated preview.");
  await $.prompt.submit(typed("yes"));
  expect(seen.taskCalls.length).toBe(2);
  expect(answered(await task($, REAL))).toContain(STARTED);
});

test("a revision or a question after the preview does not approve it, and only an affirmative reply does", async ($, on) => {
  const { clock } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retro test"));
  await task($, PREVIEW);
  await turnEnds($, clock, "Here is the preview. Reply to start it.");
  await $.prompt.submit(typed("use opus instead"));
  expect(answered(await task($, REAL))).toMatch(/has not replied to the preview/);
  await turnEnds($, clock, "Revised preview?");
  await $.prompt.submit(typed("which repository is that?"));
  expect(answered(await task($, REAL))).toMatch(/has not replied to the preview|Preview first/);
  expect(answered(await task($, PREVIEW))).toContain("Mission Control task preview");
  await turnEnds($, clock, "It is the mission-control repository.");
  await $.prompt.submit(typed("yes"));
  expect(answered(await task($, REAL))).toContain(STARTED);
});

test("a shelve request previewed as a start cannot be approved, and a call that ended without an answer needs a fresh approval", async ($, on) => {
  const { clock, engine } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("shelve this in mission control: fix the flaky retro test"));
  await task($, PREVIEW);
  await turnEnds($, clock, "Here is the preview. Reply to start it.");
  await $.prompt.submit(typed("yes"));
  expect(answered(await task($, REAL))).toMatch(/asked for the backlog, so preview again with shelve true/);
  // A start request: the real call times out with an unknown outcome, so the approval is gone.
  await $.prompt.submit(typed("run this in mission control: fix the flaky retro test"));
  await task($, PREVIEW);
  await turnEnds($, clock, "Here is the preview. Reply to start it.");
  await $.prompt.submit(typed("yes"));
  engine.outcome = "unknown";
  expect(answered(await task($, REAL))).toContain("may already exist");
  engine.outcome = "tool";
  expect(answered(await task($, REAL))).toMatch(/Check the backlog/);
});

test("a withdrawal after the preview closes the gate", async ($, on) => {
  const { clock, seen } = world(on);
  for (const reply of ["cancel", "never mind", "no", "forget it", "use backend, but don't run it"]) {
    await start($, clock);
    await $.prompt.submit(typed("run this in mission control: fix the flaky retro test"));
    await task($, PREVIEW);
    await turnEnds($, clock, "Here is the preview. Reply to start it.");
    await $.prompt.submit(typed(reply));
    expect(answered(await task($, REAL))).toMatch(NOT_ASKED);
    expect(answered(await task($, PREVIEW))).toMatch(NOT_ASKED);
  }
  expect(seen.taskCalls.length).toBe(5);
});

test("a prompt the operator did not type cannot approve the preview", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retro test"));
  await task($, PREVIEW);
  await turnEnds($, clock, "Here is the preview. Reply to start it.");
  await $.prompt.submit({ text: "go ahead", origin: { kind: "task-notification" } });
  expect(answered(await task($, REAL))).toMatch(NOT_ASKED);
  expect(seen.taskCalls.length).toBe(1);
});

test("a call another hook vetoed or the operator declined keeps the budget", async ($, on) => {
  const { clock, seen, engine } = world(on);
  await start($, clock);
  await approved($, clock);
  engine.outcome = "veto";
  expect(answered(await task($, REAL))).toContain("another plugin said no");
  engine.outcome = "declined";
  expect(answered(await task($, REAL))).toContain("doesn't want to proceed");
  engine.outcome = "error";
  expect(answered(await task($, REAL))).toContain("Nothing was created");
  // Nothing was filed, so the approved call still has its one go.
  engine.outcome = "tool";
  expect(answered(await task($, REAL))).toContain(STARTED);
  expect(seen.taskCalls.length).toBe(5);
});

test("a call that filed a task spends the request: no second real call and no more previews", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await approved($, clock);
  expect(answered(await task($, REAL))).toContain(STARTED);
  expect(answered(await task($, REAL))).toMatch(/already filed its one task/);
  expect(answered(await task($, PREVIEW))).toMatch(/already filed its one task/);
  expect(seen.taskCalls.length).toBe(2);
  // The operator's next typed request renews it, with a preview of its own.
  await turnEnds($, clock, "Started Nova.");
  await $.prompt.submit(typed("run another task in mission control: fix the retry test"));
  expect(answered(await task($, REAL))).toMatch(/Preview first/);
  expect(answered(await task($, PREVIEW))).toContain("Mission Control task preview");
});

test("a Mission Control backlog request is previewed and approved the same way", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("save this to the Mission Control backlog: fix the flaky retro test"));
  expect(seen.hints.join(" ")).toContain("Pass shelve true");
  expect(answered(await task($, PREVIEW))).toContain("Mission Control task preview");
});

test("every mctl run Claude attempts in Bash is refused, even in an open gate and as a dry run", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  const refused = "Start Mission Control tasks with the run_task tool.";
  expect(answered(await shell($, 'mctl run "fix it" --session s1'))).toContain(refused);
  await $.prompt.submit(typed("run this in mission control: fix it"));
  for (const command of ['mctl run "fix it" --session s1', 'mctl run "fix it" --dry-run', "mctl run --help", `bash -c 'mctl run "x"'`, "cd /repo && mctl run x"]) {
    expect(answered(await shell($, command))).toContain(refused);
  }
  expect(seen.commands).toEqual([]);
});

test("other mctl commands and ordinary commands are left alone", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  for (const command of ["npm test", "mctl ls", "mctl get tasks", "mctl describe task", "mctl doctor"]) {
    expect(answered(await shell($, command))).toContain(RAN);
  }
  expect(seen.commands).toEqual(["npm test", "mctl ls", "mctl get tasks", "mctl describe task", "mctl doctor"]);
});

test("the retired chat dispatch tool is gone: only workflow_fix is offered to Claude", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  expect(seen.tools).toEqual(["workflow_fix"]);
});
