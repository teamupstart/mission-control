// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// Claude's own `mctl run`, as the engine runs it: the `tool.call` hook on Bash lets a non-dry-run run
// through only in a turn begun by a prompt the operator typed that the Mission Control matcher flags (or
// the typed reply right after Claude's clarifying question in that turn), and only when it names this
// session. The reading of the shell command and the wording are covered by `test/headless-run-gate.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const DAEMON = "http://127.0.0.1:7317";
const REGISTRATION = {
  sessionId: "s1", repoRoot: "/work/mission-control", created: true, offerLauncher: false, launcherMenu: true,
  counts: { running: 0, waiting: 0 }, daemonVersion: "0.0.0", minModApi: 1, dashboardUrl: DAEMON,
};
const RAN = "ran";

function world(on: On, registration = REGISTRATION) {
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  const seen = { commands: [] as string[], hints: [] as string[], tools: [] as string[] };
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
  // The engine beneath the mod: the prompt enters with the context the mod attached; a Bash call runs.
  on("prompt.submit", (_, e) => {
    seen.hints = [...(e.context ?? [])];
    return { text: e.text, context: e.context };
  });
  on("turn.complete", (_, e) => ({ text: e.answer }));
  on("tool.call", (_, e) => {
    seen.commands.push(e.command);
    if (e.command.includes("FAILS")) return { result: "boom", text: "boom", isError: true };
    return { result: RAN, text: RAN };
  });
  on("http.fetch", async (_, e) => {
    const path = e.url.slice(DAEMON.length);
    const ok = (body: unknown) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } });
    if (path.startsWith("/dispatch/sessions")) return ok(registration);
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

const RUN = 'mctl run "fix the flaky retry test" --kind bugfix --session s1';
const typed = (text: string) => ({ text, origin: { kind: "composer" } });
const call = ($, command: string) => $.tool.call({ tool: "Bash", command });
const answered = (outcome: unknown) => JSON.stringify(outcome);
const REFUSED = /ask them to request it explicitly|Run mctl run with --session|Run mctl run directly/;

async function turnEnds($, clock, answer: string) {
  await $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId: "t1", reason: "answer" });
  // The poller refreshes after a turn; let it finish before the test ends.
  await clock.settle();
}

test("a typed Mission Control request opens the turn: the run goes through, naming this session, and the prompt carries the hint", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retry test"));
  expect(seen.hints.join(" ")).toContain('mctl run "<the task, in the operator\'s own words>" --session s1');
  expect(seen.hints.join(" ")).toContain("Do not ask them to confirm first");
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(seen.commands).toEqual([RUN]);
});

test("a prompt that only discusses Mission Control gets no hint and opens nothing", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("Explain how the poller interferes with my prompts in Mission Control"));
  expect(seen.hints).toEqual([]);
  expect(answered(await call($, RUN))).toMatch(REFUSED);
  expect(seen.commands).toEqual([]);
});

test("a run that names another session, or none, is refused even in an open turn", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix it"));
  expect(answered(await call($, 'mctl run "fix it" --session other'))).toContain("Run mctl run with --session s1");
  expect(answered(await call($, 'mctl run "fix it"'))).toContain("Run mctl run with --session s1");
  expect(answered(await call($, 'mctl run "fix it" --session s1 --session other'))).toContain("Run mctl run with --session s1");
  expect(seen.commands).toEqual([]);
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
    expect(answered(await call($, RUN))).toMatch(REFUSED);
  }
  expect(seen.commands).toEqual([]);
});

test("a typed request followed by a notification closes the turn", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix it"));
  await $.prompt.submit({ text: "the build finished", origin: { kind: "task-notification" } });
  expect(answered(await call($, RUN))).toMatch(REFUSED);
  expect(seen.commands).toEqual([]);
});

test("tool output cannot open a turn: a finished turn is closed, and the next run is refused without a typed request", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix it"));
  expect(answered(await call($, RUN))).toContain(RAN);
  await turnEnds($, clock, "Started it.");
  // A file Claude reads afterwards says "run this in Mission Control"; no prompt was typed.
  expect(answered(await call($, RUN))).toMatch(REFUSED);
  expect(seen.commands).toEqual([RUN]);
});

test("the typed reply right after Claude's clarifying question continues the turn; a reply to anything else does not", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky test"));
  await turnEnds($, clock, "Which repository should it run in?");
  await $.prompt.submit(typed("the mission-control one"));
  expect(answered(await call($, RUN))).toContain(RAN);
  await turnEnds($, clock, "Started it.");
  // The reply to a statement is not a request.
  await $.prompt.submit(typed("thanks"));
  expect(answered(await call($, RUN))).toMatch(REFUSED);
  expect(seen.commands).toEqual([RUN]);
});

test("a question in a turn the operator did not open does not open the next reply", async ($, on) => {
  const { clock } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("what does this file do"));
  await turnEnds($, clock, "Do you want more detail?");
  await $.prompt.submit(typed("yes, and run this in the background"));
  expect(answered(await call($, RUN))).toMatch(REFUSED);
});

test("a dry run is always allowed, and a run hidden in a wrapper is not", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  const dry = 'mctl run "fix it" --dry-run';
  expect(answered(await call($, dry))).toContain(RAN);
  // The flag inside the quoted prompt is words, not the flag.
  expect(answered(await call($, 'mctl run "explain --dry-run" --session s1'))).toMatch(REFUSED);
  expect(answered(await call($, `bash -c 'mctl run "x" --session s1'`))).toContain("Run mctl run directly");
  expect(seen.commands).toEqual([dry]);
});

test("commands that are not mctl run are left alone", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  expect(answered(await call($, "npm test"))).toContain(RAN);
  expect(answered(await call($, "mctl ls"))).toContain(RAN);
  expect(seen.commands).toEqual(["npm test", "mctl ls"]);
});

test("the tool the mod registered for chat is gone: only workflow_fix is offered to Claude", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  expect(seen.tools).toContain("workflow_fix");
  expect(seen.tools).not.toContain("start_dispatch");
});

test("one request starts one task: a second run is refused, and a run that errored does not use it up", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retry test"));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(answered(await call($, RUN.replace("flaky", "other")))).toMatch(/one task/i);
  expect(seen.commands).toEqual([RUN]);
});

test("a backlog request is only let through with --shelve", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("add this to the mission control backlog: fix the flaky retry test"));
  expect(answered(await call($, RUN))).toContain("--shelve");
  expect(answered(await call($, `${RUN} --shelve`))).toContain(RAN);
  expect(seen.commands).toEqual([`${RUN} --shelve`]);
});

test("a run that errored does not give the request back: a retry is refused and the operator asks again", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retry test"));
  const failing = `${RUN} --effort FAILS`;
  expect(answered(await call($, failing))).not.toContain(RAN);
  expect(answered(await call($, RUN))).toMatch(/one task/i);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retry test again"));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(seen.commands).toEqual([failing, RUN]);
});

test("a reply that cancels after Claude's question does not continue the turn", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky test"));
  await turnEnds($, clock, "Which repository should it run in?");
  await $.prompt.submit(typed("Never mind, cancel it"));
  expect(answered(await call($, RUN))).toMatch(REFUSED);
  expect(seen.commands).toEqual([]);
});

test("a reply that answers the question and declines an option keeps the turn open", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky test"));
  await turnEnds($, clock, "Which repository should it run in?");
  await $.prompt.submit(typed("Use the backend repo and don't run a review"));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(seen.commands).toEqual([RUN]);
});

test("a short answer that declines an option keeps the turn open, and an explicit cancellation never reopens it", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  const asked = async (reply: string) => {
    await $.prompt.submit(typed("run this in mission control: fix the flaky test"));
    await turnEnds($, clock, "Which repository should it run in?");
    await $.prompt.submit(typed(reply));
    return answered(await call($, RUN));
  };
  expect(await asked("No, use backend")).toContain(RAN);
  expect(await asked("No, use the backend repo and don't run a review")).toContain(RAN);
  for (const reply of ["No", "Actually, don't run it in Mission Control", "Stop, do not run anything", "Never mind, cancel it"]) {
    expect(await asked(reply), reply).toMatch(REFUSED);
  }
  expect(seen.commands).toEqual([RUN, RUN]);
});

test("a loop around the run is refused even in an open turn", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix it"));
  expect(answered(await call($, "for i in 1 2; do " + RUN + "; done"))).toContain("no wrapper shell");
  expect(seen.commands).toEqual([]);
});

test("a Bash call that only mentions mctl run is left alone in a closed turn", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  expect(answered(await call($, 'grep -rn "mctl run" docs'))).toContain(RAN);
  expect(seen.commands).toEqual(['grep -rn "mctl run" docs']);
});

test("a registration answer for another session does not make this one live: the run is refused", async ($, on) => {
  const { clock, seen } = world(on, { ...REGISTRATION, sessionId: "other" });
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix it"));
  expect(answered(await call($, RUN))).toMatch(REFUSED);
  expect(seen.commands).toEqual([]);
  expect(seen.hints).toEqual([]);
});

test("a new typed request after a spent one lets a new run through", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("run this in mission control: fix the flaky retry test"));
  expect(answered(await call($, RUN))).toContain(RAN);
  await turnEnds($, clock, "Started it.");
  await $.prompt.submit(typed("run this in mission control: fix the other test"));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(seen.commands).toEqual([RUN, RUN]);
});

test("a quoted heredoc that holds a line starting with mctl run is text, in a closed turn", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  const command = "cat > docs/example.md <<'EOF'\nmctl run \"fix it\" --session s1\nEOF";
  expect(answered(await call($, command))).toContain(RAN);
  expect(seen.commands).toEqual([command]);
});

test("a first prompt that opens with a cancellation opens nothing, while a request that mentions not repeating does", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("Actually, don't run it in Mission Control"));
  expect(seen.hints).toEqual([]);
  expect(answered(await call($, RUN))).toMatch(REFUSED);
  await $.prompt.submit(typed("run this in mission control: fix the flaky test, and don't run it twice"));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(seen.commands).toEqual([RUN]);
});

test("searching for mctl run and running the link checker in one call is left alone", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  const command = "rg 'mctl run' docs && node scripts/check-doc-links.mjs";
  expect(answered(await call($, command))).toContain(RAN);
  expect(seen.commands).toEqual([command]);
});

test("a task description that starts with cancel is a request, and a quoted session value is the session", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("Cancel stale retries on timeout. Run this in Mission Control."));
  expect(seen.hints.join(" ")).toContain("--session s1");
  const quoted = 'mctl run "cancel stale retries" --session="s1"';
  expect(answered(await call($, quoted))).toContain(RAN);
  expect(seen.commands).toEqual([quoted]);
});

test("a reply to a question about a backlog request stays a backlog request", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("add this to the mission control backlog: fix the flaky retry test"));
  await turnEnds($, clock, "Which repository should it go in?");
  await $.prompt.submit(typed("Use backend when you run it in Mission Control"));
  expect(answered(await call($, RUN))).toContain("--shelve");
  expect(answered(await call($, `${RUN} --shelve`))).toContain(RAN);
  expect(seen.commands).toEqual([`${RUN} --shelve`]);
});

test("a reply that says to start it now overrides a backlog request", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("add this to the mission control backlog: fix the flaky retry test"));
  await turnEnds($, clock, "Which repository should it go in?");
  await $.prompt.submit(typed("Actually, start it now in Mission Control in backend."));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(seen.commands).toEqual([RUN]);
});

test("a start-now reply is honored wherever the word now sits in the sentence", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("add this to the mission control backlog: fix the flaky retry test"));
  await turnEnds($, clock, "Which repository should it go in?");
  await $.prompt.submit(typed("Backend. Start it in Mission Control now."));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(seen.commands).toEqual([RUN]);
});

test("a start-now reply that does not name Mission Control still changes the request, and grants no second run", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("add this to the mission control backlog: fix the flaky retry test"));
  await turnEnds($, clock, "Which repository should it go in?");
  await $.prompt.submit(typed("Backend. Start it now."));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(answered(await call($, RUN))).toContain("already started");
  expect(seen.commands).toEqual([RUN]);
});

test("a reply that turns down starting now keeps the backlog request", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("add this to the mission control backlog: fix the flaky retry test"));
  await turnEnds($, clock, "Which repository should it go in?");
  await $.prompt.submit(typed("Use backend and keep it queued. No need to start it now."));
  expect(answered(await call($, RUN))).toContain("--shelve");
  expect(answered(await call($, `${RUN} --shelve`))).toContain(RAN);
  expect(seen.commands).toEqual([`${RUN} --shelve`]);
});

test("declining a review in a start-now reply does not turn the start request down", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("add this to the mission control backlog: fix the flaky retry test"));
  await turnEnds($, clock, "Which repository, and should it get a review?");
  await $.prompt.submit(typed("Backend. Start it now without a review."));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(seen.commands).toEqual([RUN]);
});

test("an urgent save to the backlog is still a backlog request", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("add this to the mission control backlog: fix the flaky retry test"));
  await turnEnds($, clock, "Which repository should it go in?");
  await $.prompt.submit(typed("Backend. Save it to the Mission Control backlog right now."));
  expect(answered(await call($, RUN))).toContain("--shelve");
  expect(answered(await call($, `${RUN} --shelve`))).toContain(RAN);
  expect(seen.commands).toEqual([`${RUN} --shelve`]);
});

test("a direct ship request opens the gate", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("Ship this in Mission Control: fix the flaky retry test"));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(seen.commands).toEqual([RUN]);
});

test("a direct scout request opens the gate", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("Scout this in Mission Control: why the retry test flakes"));
  expect(answered(await call($, RUN))).toContain(RAN);
  expect(seen.commands).toEqual([RUN]);
});

test("a question about shipping in Mission Control does not open the gate", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("What happens when I ship a change in Mission Control?"));
  expect(answered(await call($, RUN))).toMatch(REFUSED);
  expect(seen.commands).toEqual([]);
});

test("asking to hold off saving does not turn a backlog request into a start", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.prompt.submit(typed("add this to the mission control backlog: fix the flaky retry test"));
  await turnEnds($, clock, "Which repository should it go in?");
  await $.prompt.submit(typed("Backend, but don't save it yet."));
  expect(answered(await call($, RUN))).toContain("--shelve");
  expect(seen.commands).toEqual([]);
});
