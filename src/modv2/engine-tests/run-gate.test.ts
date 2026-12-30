// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// Claude's `run_task` and `dispatch_task` calls, as the engine runs them: the `tool.call` hooks on the Mission
// Control MCP tools let work start only in a turn begun by a prompt the operator typed that names Mission
// Control, with no preview or approval. The shell's run subcommand of `mctl` is refused outright. The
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
const DISPATCH = "mcp__mission-control__dispatch_task";
const CALL = { prompt: "Fix the flaky retro test." };
const STARTED = "Started: Nova.";

function world(on: On) {
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  const seen = { commands: [] as string[], hints: [] as string[], tools: [] as string[], taskCalls: [] as unknown[] };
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
    if (e.tool === TOOL || e.tool === DISPATCH) {
      seen.taskCalls.push(e);
      return { result: STARTED, text: STARTED };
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
  return { clock, seen };
}

async function start($, clock) {
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
}

const typed = (text: string) => ({ text, origin: { kind: "composer" } });
const task = ($, input: Record<string, unknown> = CALL) => $.tool.call({ tool: TOOL, ...input });
const dispatch = ($) => $.tool.call({ tool: DISPATCH, taskId: "t1" });
const shell = ($, command: string) => $.tool.call({ tool: "Bash", command });
const answered = (outcome: unknown) => JSON.stringify(outcome);
const NOT_ASKED = /add \\"in Mission Control\\" to their request/;

async function turnEnds($, clock, answer: string) {
  await $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId: "t1", reason: "answer" });
  // The poller refreshes after a turn; let it finish before the test ends.
  await clock.settle();
}

test("a typed Mission Control request starts every task it names at once, and the prompt carries the run_task hint", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("Run these three in Mission Control"));
  const hint = seen.hints.join(" ");
  expect(hint).toContain("run_task once for each task");
  expect(hint).not.toContain("dryRun");
  for (const _ of [1, 2, 3]) expect(answered(await task($))).toContain(STARTED);
  expect(answered(await dispatch($))).toContain(STARTED);
  expect(seen.taskCalls.length).toBe(4);
});

test("a prompt that does not name Mission Control gets no hint and opens nothing", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  for (const words of ["Run a task to fix the flaky test", "Go ahead and start the tasks", "Create a task to fix the flaky retro test", "Spin up a subagent for this", "Fix the Mission Control dashboard", "Explain how the poller works in Mission Control"]) {
    await $.prompt.submit(typed(words));
    expect(seen.hints).toEqual([]);
    expect(answered(await task($))).toMatch(NOT_ASKED);
    expect(answered(await dispatch($))).toMatch(NOT_ASKED);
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
    expect(answered(await task($))).toMatch(NOT_ASKED);
  }
  expect(seen.taskCalls).toEqual([]);
});

test("a finished turn is closed, so a file read afterwards cannot start anything", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix it"));
  await turnEnds($, clock, "Started Nova.");
  await $.prompt.submit(typed("thanks"));
  expect(answered(await task($))).toMatch(NOT_ASKED);
  expect(seen.taskCalls).toEqual([]);
});

test("answering Claude's question continues the request, and a notification in between does not cancel it", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retro test"));
  await turnEnds($, clock, "Which repository?");
  await $.prompt.submit({ text: "the build finished", origin: { kind: "task-notification" } });
  expect(answered(await task($))).toMatch(NOT_ASKED);
  await turnEnds($, clock, "The build finished.");
  await $.prompt.submit(typed("the poller one"));
  expect(answered(await task($))).toContain(STARTED);
  expect(seen.taskCalls.length).toBe(1);
});

test("a withdrawal in answer to a question closes the gate", async ($, on) => {
  const { clock, seen } = world(on);
  for (const reply of ["cancel", "never mind", "no", "forget it", "use backend, but don't run it"]) {
    await start($, clock);
    await $.prompt.submit(typed("run this in mission control: fix the flaky retro test"));
    await turnEnds($, clock, "Which repository?");
    await $.prompt.submit(typed(reply));
    expect(answered(await task($))).toMatch(NOT_ASKED);
  }
  expect(seen.taskCalls).toEqual([]);
});

test("a backlog request saves instead of starting", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("save this to the Mission Control backlog: fix the flaky retro test"));
  expect(seen.hints.join(" ")).toContain("Pass shelve true");
  expect(answered(await task($))).toMatch(/call run_task with shelve true/);
  expect(answered(await dispatch($))).toMatch(/asked for the backlog/);
  expect(answered(await task($, { ...CALL, shelve: true }))).toContain(STARTED);
  expect(seen.taskCalls.length).toBe(1);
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

test("once the work is filed, a closing offer does not carry the request into the next prompt", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retro test"));
  expect(answered(await task($))).toContain(STARTED);
  await turnEnds($, clock, "Started Nova. Anything else?");
  await $.prompt.submit(typed("tidy the README"));
  expect(answered(await task($))).toMatch(NOT_ASKED);
  expect(seen.taskCalls.length).toBe(1);
});

test("a notification delivered into the operator's turn closes it", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retro test"));
  await $.prompt.submit({ text: "the build finished", origin: { kind: "task-notification" } });
  expect(answered(await task($))).toMatch(NOT_ASKED);
  expect(seen.taskCalls).toEqual([]);
});

test("only a ready preview lets a preview request go ahead", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control, but show me a preview first"));
  await task($, { ...CALL, dryRun: true });
  await turnEnds($, clock, "Which repository?");
  await $.prompt.submit(typed("backend"));
  expect(answered(await task($))).toContain("asked for a preview first");
  expect(seen.taskCalls.length).toBe(1);
});
