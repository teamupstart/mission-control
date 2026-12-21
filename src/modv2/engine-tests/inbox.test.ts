// @ts-nocheck
// Not part of the repository's type check, as with `banner.test.ts` beside it: the kit it imports
// (`claude-code/testing`) is the engine's own. The engine type-checks it under `claude plugin test`.
//
// The inbox pane as the engine draws it: `claude plugin test` mounts it on each surface, which
// rejects a tree that surface cannot draw. The hooks registered with `on` stand for the engine and
// the Mission Control daemon, so nothing reaches a real daemon and no model is called. The pure
// layers are covered by `test/modv2-inbox-*.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const DAEMON = "http://127.0.0.1:7317";

const pane = <S extends "terminal" | "desktop">(surface: S, placement: "dock" | "full" = "dock") =>
  ({
    plugin: "mission-controller",
    surface,
    component: "Pane",
    requestId: "mission-control-inbox",
    props: { title: "Inbox", isFocused: false, bodyColumns: 48, placement, scroll: { offset: 0, bodyRows: 30 }, view: {} },
  }) as const;

const REGISTRATION = {
  sessionId: "s1",
  repoRoot: null,
  created: true,
  offerLauncher: false,
  counts: { running: 1, waiting: 1 },
  daemonVersion: "0.0.0",
  minModApi: 1,
  dashboardUrl: DAEMON,
};

const INBOX = {
  items: [
    { taskId: "ask", title: "auth-docs", kind: "ship", state: "waiting", origin: "dashboard", changedAt: 2, canMessage: true, agent: "codex", runtime: "sdk", pending: { reviewId: "r1", kind: "question", question: "Delete the shim?", allowsText: true, dashboardOnly: false } },
    {
      taskId: "fix", title: "fix-auth-bug", kind: "ship", state: "running", origin: "dashboard", changedAt: 1, canMessage: true, agent: "claude", runtime: "sdk", model: "Opus 4.8", elapsedMs: 720_000,
      run: {
        workflowId: "w", slug: "general-review", version: 1, status: "running", phase: "review", step: 2, of: 3, checks: [], blockedReason: null, reviewers: [],
        stages: [
          { name: "Checks", tone: "passed", members: [{ name: "lint", kind: "check", tone: "passed" }] },
          { name: "Review", tone: "running", members: [{ name: "risk-review", kind: "reviewer", tone: "passed" }, { name: "design-review", kind: "reviewer", tone: "running" }] },
          { name: "Ship", tone: "waiting", members: [{ name: "pull request", kind: "action", tone: "waiting" }] },
        ], stageIndex: 1,
      },
    },
  ],
  needsYou: ["ask"],
  counts: { waiting: 1, blocked: 0, ready: 0, running: 1, queued: 0, shelved: 0, failed: 0 },
  slots: { used: 1, ceiling: 4 },
  dashboardOnly: 0,
};

const RESIDENTS = {
  residents: [
    { runId: "run-1", taskId: "res", name: "Librarian", builtIn: true, repos: 1, loopState: "waiting", needsYou: false, iteration: 3, nextWakeAt: null, pauseReason: null, wakeReason: null, runRequestedAt: null, contextPercent: 40, costUsd: null },
  ],
};

const TRANSCRIPT = {
  sessionId: "live-1",
  messages: [
    { id: "m1", role: "user", text: "fix the failing auth tests", tools: [], ts: 1 },
    { id: "m2", role: "assistant", text: "Found it: the TTL is in **seconds**.", tools: [{ name: "Bash", input: '{"command":"npm test"}' }], ts: 2 },
  ],
  next: 120,
  canMessage: true,
  state: "running",
  elapsedMs: 1000,
  costUsd: null,
  subagents: [],
};

function answer(url: string): unknown {
  if (url.includes("/dispatch/sessions")) return REGISTRATION;
  if (url.includes("/dispatch/inbox")) return INBOX;
  if (url.includes("/dispatch/residents")) return RESIDENTS;
  if (url.includes("/dispatch/tasks/fix/transcript")) return TRANSCRIPT;
  return null;
}

/** The engine beneath the mod, with a daemon that answers the routes above and records every call. */
function world(on: On, asked: string[], opened: unknown[], route: (e: { url: string; init?: { body?: string } }) => unknown = (e) => answer(e.url)) {
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: 0 }));
  on("ui.open", (_, e) => {
    opened.push(e);
    return { value: { isPlaced: true } };
  });
  on("ui.panes", () => ({ value: [] }));
  on("http.fetch", (_, e) => {
    asked.push(e.url);
    const body = route(e);
    return { value: { status: body ? 200 : 404, ok: body !== null, headers: {}, text: JSON.stringify(body ?? { error: "no route" }) } };
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  return clock;
}

test("the inbox opens on Running as cards, switches tabs, and follows a session full screen", async ($, on) => {
  const asked: string[] = [];
  const opened: { placement?: string; closeOnEscape?: boolean }[] = [];
  const clock = world(on, asked, opened);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(opened.length).toBe(0);
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();
  expect(opened.at(-1)?.placement).toBeUndefined();

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount(pane(surface));
    // Running first: the active session's card, and no resident until its tab is chosen.
    expect(await ui.find({ type: "Text", text: /fix-auth-bug/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /Opus 4\.8 · 12m/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /general-review/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /stage 2 · waiting on design/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /design/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /R2\/3/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /Librarian/ })).toBeUndefined();
    await ui.press({ key: "tab:residents" });
    expect(await ui.find({ type: "Text", text: /Librarian/ })).toBeDefined();
    await ui.press({ key: "tab:needs-you" });
    expect(await ui.find({ type: "Text", text: /Delete the shim\?/ })).toBeDefined();
    await ui.press({ key: "tab:sessions" });

    // Pressing a card follows its session in the whole window, Esc armed to come back.
    await ui.press({ key: "session:fix" });
    await clock.settle();
    expect(opened.at(-1)?.placement).toBe("full");
    expect(opened.at(-1)?.closeOnEscape).toBe(true);
    expect(await ui.find({ type: "Text", text: /^You$/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /fix the failing auth tests/ })).toBeDefined();
    expect(await ui.find({ type: "Markdown" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /^Bash$/ })).toBeDefined();
    expect(await ui.find({ type: "Input" })).toBeDefined();
    await ui.press({ key: "nav:back" });
    await clock.settle();
    expect(opened.at(-1)?.placement).toBeUndefined();
    await ui.unmount();
  }

  // Only the routes a mod may call.
  for (const url of asked) expect(/\/dispatch\/|\/api\/health/.test(url)).toBe(true);
});

test("a session card with a pull request and a failed reviewer draws its fifth line", async ($, on) => {
  const asked: string[] = [];
  const opened: unknown[] = [];
  const failing = {
    ...INBOX,
    items: INBOX.items.map((row) =>
      row.taskId === "fix"
        ? {
            ...row,
            pr: { number: 482, url: "https://example.test/pr/482", checks: "failing" },
            run: { ...row.run, reviewers: [{ name: "security-review", runner: "claude", model: null, state: "failed", attempt: 1, startedAt: null, endedAt: null, failure: null }] },
          }
        : row,
    ),
  };
  const clock = world(on, asked, opened, (e) => (e.url.includes("/dispatch/inbox") ? failing : answer(e.url)));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();
  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount(pane(surface));
    expect(await ui.find({ type: "Text", text: /#482 · checks failing/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /╳ security$/ })).toBeDefined();
    await ui.unmount();
  }
});

test("a question in Needs you is answered in place, through the same route v1's pane uses", async ($, on) => {
  const asked: string[] = [];
  const posted: { url: string; body: unknown }[] = [];
  const opened: unknown[] = [];
  const options = { ...INBOX, items: INBOX.items.map((row) => (row.taskId === "ask" ? { ...row, pending: { ...row.pending, options: ["Yes", "No"] } } : row)) };
  const clock = world(on, asked, opened, (e) => {
    if (e.url.includes("/dispatch/answers")) {
      posted.push({ url: e.url, body: JSON.parse(e.init.body) });
      return { reviewId: "r1", taskId: "ask", sent: "Yes", at: 3 };
    }
    return e.url.includes("/dispatch/inbox") ? options : answer(e.url);
  });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  // Both surfaces draw the controls inside the card; the terminal one answers.
  const desktop = await $.ui.mount(pane("desktop"));
  await desktop.press({ key: "tab:needs-you" });
  expect(await desktop.find({ type: "Input" })).toBeDefined();
  await desktop.unmount();

  const ui = await $.ui.mount(pane("terminal"));
  await ui.press({ key: "tab:needs-you" });
  expect(await ui.find({ type: "Input" })).toBeDefined();
  await ui.press({ key: "answer:ask:1" });
  await clock.settle();
  expect(posted.length).toBe(1);
  expect(posted[0].body).toMatchObject({ action: "answer", sessionId: "s1", cwd: "/repo", taskId: "ask", reviewId: "r1", option: "Yes" });
  expect(await ui.find({ type: "Text", text: /Sent to "auth-docs": Yes/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Delete the shim\?/ })).toBeUndefined();
  await ui.unmount();
});

test("a plan in Needs you opens its changes field and is approved in place, through the same route v1's pane uses", async ($, on) => {
  const asked: string[] = [];
  const posted: unknown[] = [];
  const opened: unknown[] = [];
  const planned = {
    ...INBOX,
    items: INBOX.items.map((row) =>
      row.taskId === "ask" ? { ...row, pending: { reviewId: "p1", kind: "plan", summary: "Split the auth module", revisionHash: "abcdef0123456789", allowsText: false, dashboardOnly: false } } : row,
    ),
  };
  const clock = world(on, asked, opened, (e) => {
    if (e.url.includes("/dispatch/answers")) {
      const body = JSON.parse(e.init.body);
      posted.push(body);
      return { reviewId: "p1", taskId: "ask", sent: body.action === "approve_plan" ? "Approved" : body.text, at: 3 };
    }
    return e.url.includes("/dispatch/inbox") ? planned : answer(e.url);
  });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  // Both surfaces draw the plan's decision inside its card.
  const desktop = await $.ui.mount(pane("desktop"));
  await desktop.press({ key: "tab:needs-you" });
  expect(await desktop.find({ type: "Text", text: /Revision abcdef01/ })).toBeDefined();
  await desktop.press({ key: "changes:ask" });
  expect(await desktop.find({ type: "Input" })).toBeDefined();
  await desktop.unmount();

  const ui = await $.ui.mount(pane("terminal"));
  await ui.press({ key: "tab:needs-you" });
  await ui.press({ key: "approve:ask" });
  await clock.settle();
  expect(posted).toEqual([{ action: "approve_plan", taskId: "ask", reviewId: "p1", revisionHash: "abcdef0123456789", sessionId: "s1", cwd: "/repo" }]);
  expect(await ui.find({ type: "Text", text: /Sent to "auth-docs": Approved/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Split the auth module/ })).toBeUndefined();
  await ui.unmount();
});

test("a multi-decision review is answered in Needs you one decision at a time, and sent together as one reply", async ($, on) => {
  const asked: string[] = [];
  const posted: unknown[] = [];
  const opened: unknown[] = [];
  const slugs = ["memory-one", "memory-two"];
  const form = {
    revisionHash: "h1",
    body: "## memory-one\nFirst memory text in full.\n\n## memory-two\nSecond memory text in full.",
    decisions: slugs.map((id) => ({ id, question: `Commit ${id}?`, allowsText: true, options: [{ id: "add", label: "Commit this memory" }, { id: "skip", label: "Skip it" }] })),
  };
  const withForm = {
    ...INBOX,
    items: INBOX.items.map((row) =>
      row.taskId === "ask" ? { ...row, pending: { reviewId: "rf", kind: "plan-decisions", question: "Retro", allowsText: false, dashboardOnly: true, decisions: 2, form } } : row,
    ),
  };
  const clock = world(on, asked, opened, (e) => {
    if (e.url.includes("/dispatch/answers")) {
      posted.push(JSON.parse(e.init.body));
      return { reviewId: "rf", taskId: "ask", sent: "1. Commit this memory | 2. my words", at: 3 };
    }
    return e.url.includes("/dispatch/inbox") ? withForm : answer(e.url);
  });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  const ui = await $.ui.mount(pane("terminal"));
  await ui.press({ key: "tab:needs-you" });
  expect(await ui.find({ type: "Text", text: /Memory 1 of 2/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /First memory text in full/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Mission Control ↗/ })).toBeUndefined();
  await ui.press({ key: "form:ask:memory-one:add" });
  expect(await ui.find({ type: "Text", text: /Memory 2 of 2/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Second memory text in full/ })).toBeDefined();
  await ui.press({ key: "form:ask:submit" });
  await clock.settle();
  expect(posted).toEqual([]);
  await ui.press({ key: "form:ask:memory-two:rewrite" });
  expect(await ui.find({ type: "Input" })).toBeDefined();
  await ui.press({ key: "form:ask:memory-two:skip" });
  await ui.press({ key: "form:ask:prev" });
  expect(await ui.find({ type: "Text", text: /Memory 1 of 2/ })).toBeDefined();
  await ui.press({ key: "form:ask:submit" });
  await clock.settle();
  expect(posted).toEqual([{
    action: "answer_decisions", taskId: "ask", reviewId: "rf", revisionHash: "h1", sessionId: "s1", cwd: "/repo",
    answers: [{ decisionId: "memory-one", option: "add" }, { decisionId: "memory-two", option: "skip" }],
  }]);
  expect(await ui.find({ type: "Text", text: /Memory 1 of 2/ })).toBeUndefined();
  await ui.unmount();
});

test("a retro's memory review, which the daemon marks, is the retro band's: Needs you does not list it and no Run retro button is drawn", async ($, on) => {
  const form = {
    revisionHash: "h1",
    body: "## memory-one\nFirst memory text in full.",
    decisions: [{ id: "memory-one", question: "Commit memory-one?", allowsText: true, options: [{ id: "add", label: "Commit this memory" }, { id: "skip", label: "Skip it" }] }],
  };
  const retro = {
    ...INBOX,
    items: INBOX.items.map((row) =>
      row.taskId === "ask"
        ? { ...row, retro: { reasons: ["steered"], because: ["you steered it"] }, pending: { reviewId: "rf", kind: "plan-decisions", question: "Retro", allowsText: false, dashboardOnly: true, decisions: 1, form, retroReview: true } }
        : row,
    ),
  };
  const clock = world(on, [], [], (e) => (e.url.includes("/dispatch/inbox") ? retro : answer(e.url)));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();
  const ui = await $.ui.mount(pane("terminal"));
  await ui.press({ key: "tab:needs-you" });
  expect(await ui.find({ type: "Text", text: /Memory 1 of 1/ })).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /First memory text in full/ })).toBeUndefined();
  expect(await ui.find({ key: "retro:ask" })).toBeUndefined();
  await ui.unmount();
});

test("a resident's detail view shows its status and next run, and pauses it through the same route v1's pane uses", async ($, on) => {
  const asked: string[] = [];
  const posted: { url: string; body: unknown }[] = [];
  const opened: unknown[] = [];
  let loopState = "waiting";
  let t0 = 0;
  const clock = world(on, asked, opened, (e) => {
    if (e.url.includes("/dispatch/residents/run-1/")) {
      posted.push({ url: e.url, body: JSON.parse(e.init.body) });
      loopState = "paused";
      return { ok: true };
    }
    if (e.url.includes("/dispatch/residents")) {
      return { residents: RESIDENTS.residents.map((run) => ({ ...run, loopState, pauseReason: loopState === "paused" ? "operator pause" : null, nextWakeAt: loopState === "paused" ? null : t0 + 5 * 60_000 + 30_000 })) };
    }
    return answer(e.url);
  });
  // The next run is measured from the engine's clock, whatever it starts at.
  t0 = clock.now();
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  // Both surfaces draw the detail view; the terminal one pauses.
  const desktop = await $.ui.mount(pane("desktop"));
  await desktop.press({ key: "tab:residents" });
  await desktop.press({ key: "resident:run-1" });
  await clock.settle();
  expect(await desktop.find({ type: "Text", text: /Waiting · next run in 5m/ })).toBeDefined();
  expect(await desktop.find({ key: "act:run-1:run-now" })).toBeDefined();
  await desktop.press({ key: "nav:back" });
  await clock.settle();
  await desktop.unmount();

  const ui = await $.ui.mount(pane("terminal"));
  await ui.press({ key: "tab:residents" });
  await ui.press({ key: "resident:run-1" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Waiting · next run in 5m/ })).toBeDefined();
  expect(await ui.find({ key: "act:run-1:run-now" })).toBeDefined();
  expect(await ui.find({ key: "act:run-1:pause" })).toBeDefined();
  expect(await ui.find({ key: "act:run-1:resume" })).toBeUndefined();
  // The status moves with the list's poll: a minute on, the next run is a minute nearer.
  await clock.advance(60_000);
  expect(await ui.find({ type: "Text", text: /Waiting · next run in 4m/ })).toBeDefined();

  await ui.press({ key: "act:run-1:pause" });
  await clock.settle();
  expect(posted.length).toBe(1);
  expect(posted[0].url).toBe(`${DAEMON}/dispatch/residents/run-1/pause`);
  expect(posted[0].body).toMatchObject({ sessionId: "s1", cwd: "/repo" });
  expect(await ui.find({ type: "Text", text: /Librarian: paused\./ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Paused · operator pause/ })).toBeDefined();
  expect(await ui.find({ key: "act:run-1:resume" })).toBeDefined();
  expect(await ui.find({ key: "act:run-1:pause" })).toBeUndefined();
  await ui.unmount();
});

test("a followed session shows what it is doing at its live edge, and the line moves with the next transcript read", async ($, on) => {
  const asked: string[] = [];
  const opened: unknown[] = [];
  let reads = 0;
  const working = {
    ...TRANSCRIPT,
    messages: [TRANSCRIPT.messages[0], { id: "m2", role: "assistant", text: "", tools: [{ name: "Bash", input: '{"command":"npm test"}' }], ts: 2 }],
    elapsedMs: 720_000,
    costUsd: 4.2,
    subagents: [{ type: "Explore", state: "running", elapsedMs: 1_000, description: null }],
  };
  const idle = { ...working, messages: [...working.messages, { id: "m3", role: "assistant", text: "All green.", tools: [], ts: 3 }], subagents: [] };
  const clock = world(on, asked, opened, (e) => {
    if (e.url.includes("/dispatch/tasks/fix/transcript")) return reads++ === 0 ? working : idle;
    return answer(e.url);
  });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  const ui = await $.ui.mount(pane("terminal"));
  await ui.press({ key: "session:fix" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Working · Bash npm test · 12m · 1 subagent/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /\$4/ })).toBeUndefined();
  expect(await ui.find({ type: "Input" })).toBeDefined();

  // The next chat read reports the turn over: the line says so.
  await clock.advance(1_500);
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Idle, waiting for a message · 12m/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Working ·/ })).toBeUndefined();
  await ui.unmount();
});

test("a running resident is unmistakable on its card and its detail view, which shows what it is doing", async ($, on) => {
  const asked: string[] = [];
  const opened: unknown[] = [];
  const clock = world(on, asked, opened, (e) => {
    if (e.url.includes("/dispatch/residents")) return { residents: RESIDENTS.residents.map((run) => ({ ...run, loopState: "working" })) };
    if (e.url.includes("/dispatch/tasks/res/transcript")) return TRANSCRIPT;
    return answer(e.url);
  });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount(pane(surface));
    await ui.press({ key: "tab:residents" });
    expect(await ui.find({ type: "Text", text: /^running/ })).toBeDefined();
    await ui.press({ key: "resident:run-1" });
    await clock.settle();
    expect(await ui.find({ type: "Text", text: /^Running/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /Working · Bash npm test/ })).toBeDefined();
    expect(await ui.find({ key: "act:run-1:run-now" })).toBeUndefined();
    await ui.press({ key: "nav:back" });
    await clock.settle();
    await ui.unmount();
  }
});

test("the inbox stays shut until it is asked for", async ($, on) => {
  const opened: unknown[] = [];
  const clock = world(on, [], opened);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(opened.length).toBe(0);
});

test("a dispatched task's first turn reads as the person's request, with what Mission Control added folded under it", async ($, on) => {
  const asked: string[] = [];
  const launchTurn = {
    ...TRANSCRIPT,
    messages: [
      { id: "m1", role: "user", text: "## Repository manifest\n\nfix the failing auth tests\n\n## Task kind contract", tools: [], ts: 1, presentation: { kind: "launch", displayText: "fix the failing auth tests" } },
      TRANSCRIPT.messages[1],
    ],
  };
  const launchContext = {
    sessionId: "live-1",
    bytes: 64,
    sections: [
      { id: "standing", label: "Standing instructions", token: "standing instructions", state: "absent", detail: "none · no rule applies to this task", bytes: null, text: null, format: "text", note: null },
      { id: "skill", label: "Task skill", token: "ship skill", state: "sent", detail: ".claude/skills/ship/SKILL.md", bytes: 32, text: "# Ship\n\n- open one pull request", format: "markdown", note: "Appended to turn one." },
      { id: "contract", label: "Mission Control", token: "contract", state: "sent", detail: "manifest · ship contract", bytes: 32, text: "## Task kind contract", format: "text", note: null },
    ],
  };
  const clock = world(on, asked, [], (e) => {
    if (e.url.includes("/dispatch/tasks/fix/launch-context")) return launchContext;
    if (e.url.includes("/dispatch/tasks/fix/transcript")) return launchTurn;
    return answer(e.url);
  });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount(pane(surface));
    // Each check names itself: the kit's expect reports no line, and this walks two levels on two surfaces.
    const sees = async (label: string, query: { type: string; text: RegExp }, present = true) => {
      if (((await ui.find(query)) !== undefined) !== present) throw new Error(`${surface}: ${label} ${present ? "is missing" : "should be gone"}`);
    };
    await ui.press({ key: "session:fix" });
    await clock.settle();
    // The launch context is read once the transcript shows the launch turn: a second step lets it land.
    await clock.settle();
    // The request alone under You; the composed prompt is not drawn as the person's words.
    await sees("the request", { type: "Text", text: /fix the failing auth tests/ });
    await sees("the composed prompt", { type: "Text", text: /Repository manifest/ }, false);
    await sees("the collapsed card", { type: "Text", text: /Added by Mission Control/ });
    // Opened: a row per section. Opened again on the skill: its text, as markdown.
    await ui.press({ key: "launch:fix" });
    await clock.settle();
    await sees("the absent row", { type: "Text", text: /none · no rule/ });
    await ui.press({ key: "launch:fix:skill" });
    await clock.settle();
    await sees("the skill's markdown", { type: "Markdown", text: /open one pull request/ });
    await sees("the skill's note", { type: "Text", text: /Appended to turn one\./ });
    // A second press closes the section; folding the card leaves it as it started, for the next surface,
    // since what the person opened is kept for the task across mounts.
    await ui.press({ key: "launch:fix:skill" });
    await clock.settle();
    await sees("the closed skill's markdown", { type: "Markdown", text: /open one pull request/ }, false);
    await ui.press({ key: "launch:fix" });
    await clock.settle();
    await sees("the folded card's rows", { type: "Text", text: /none · no rule/ }, false);
    await sees("the folded card", { type: "Text", text: /Added by Mission Control/ });
    await ui.press({ key: "nav:back" });
    await clock.settle();
    await ui.unmount();
  }
  // Read once, for the whole test: what a task was given at launch never changes.
  expect(asked.filter((url) => url.includes("/launch-context")).length).toBe(1);
});

// `/clear` ends the conversation and not the process, and raises no `session.start` after it, so the
// inbox must stay wired: its controller keeps its state and the pane keeps drawing. A session that
// exits is torn down, and the pane then draws nothing of the inbox.
test("the inbox pane survives /clear, and a session that exits tears it down", async ($, on) => {
  const asked: string[] = [];
  const opened: unknown[] = [];
  const clock = world(on, asked, opened);
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  await $.session.end({ reason: "clear", sessionId: "s1", resume: { id: "s1" } });
  await clock.settle();
  const kept = await $.ui.mount(pane("terminal"));
  expect(await kept.find({ type: "Text", text: /fix-auth-bug/ })).toBeDefined();
  await kept.unmount();

  await $.session.end({ reason: "prompt_input_exit", sessionId: "s1", resume: { id: "s1" } });
  await clock.settle();
  const gone = await $.ui.mount(pane("terminal"));
  expect(await gone.find({ type: "Text", text: /fix-auth-bug/ })).toBeUndefined();
  await gone.unmount();
});

// The launcher's own command carries the inbox words: `inbox` and `check` open the pane and put the
// keyboard on it, `pane` shows or hides it, and none of them touches the daemon's launcher routes.
const DISPATCH = (args: string) => ({ command: "mission-control-dispatch", args, origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 100 } });

test("/mission-control-dispatch inbox and check open the pane with the keyboard on it, and pane shows it", async ($, on) => {
  const opened: { focus?: boolean }[] = [];
  const clock = world(on, [], opened);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(opened.length).toBe(0);

  for (const word of ["inbox", "check"]) {
    const before = opened.length;
    const result = await $.command.run(DISPATCH(word));
    await clock.settle();
    expect(result.exitCode ?? 0).toBe(0);
    expect(result.text ?? "").not.toMatch(/not available/);
    expect(opened.length).toBeGreaterThan(before);
    expect(opened.at(-1)?.focus).toBe(true);
  }

  // `pane` is the plain toggle: with the pane stored shown by the focus above, it hides it, and a second one shows it again.
  const hidden = await $.command.run(DISPATCH("pane"));
  expect(hidden.text ?? "").toMatch(/inbox hidden/);
  const shown = await $.command.run(DISPATCH("pane"));
  await clock.settle();
  expect(shown.text ?? "").toMatch(/inbox shown/);
  expect(opened.at(-1)?.focus).toBeUndefined();
});

test("a blocked run's grant is counted, confirmed and run in place, through POST /dispatch/workflow-fixes", async ($, on) => {
  const asked: string[] = [];
  const posted: unknown[] = [];
  const opened: unknown[] = [];
  const fix = {
    id: "grant-rounds",
    role: "primary",
    label: "Grant 2 more rounds",
    explanation: "This run used every repair round its budget allowed, so it stopped.",
    confirmation: { title: "Grant 2 more repair rounds", body: "Granting 2 more lets the review carry on.", confirmLabel: "Grant the rounds", confirmHint: "Raises this run's budget only" },
    runnable: true,
    requestId: "recovery-run-1:review:3-grant-rounds",
    grant: { suggested: 2, min: 1, max: 5 },
  };
  const run = { workflowId: "w", slug: "general-review", version: 1, status: "blocked", phase: "review", step: 3, of: 3, checks: [], blockedReason: "no repair rounds left", reviewers: [], runId: "run-1", fixes: [fix] };
  const blockedInbox = { ...INBOX, items: INBOX.items.map((row) => (row.taskId === "ask" ? { ...row, state: "blocked", pending: undefined, run } : row)) };
  const clock = world(on, asked, opened, (e) => {
    // Fixes exist only while Headless mode is on, which the daemon reports at registration.
    if (e.url.includes("/dispatch/sessions")) return { ...REGISTRATION, keyboardShortcuts: true };
    if (e.url.includes("/dispatch/workflow-fixes")) {
      const body = JSON.parse(e.init.body);
      posted.push(body);
      return { ok: true, fixId: "grant-rounds", runId: "run-1", idempotent: false, rounds: body.rounds, status: "running", phase: "review" };
    }
    return e.url.includes("/dispatch/inbox") ? (posted.length === 0 ? blockedInbox : INBOX) : answer(e.url);
  });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount(pane(surface));
    await ui.press({ key: "tab:needs-you" });
    expect(await ui.find({ type: "Text", text: /Grant 2 more rounds/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /Rounds to add: 2/ })).toBeDefined();
    await ui.unmount();
  }

  const ui = await $.ui.mount(pane("terminal"));
  await ui.press({ key: "tab:needs-you" });
  await ui.press({ key: "fix-more:ask:grant-rounds" });
  await ui.press({ key: "fix:ask:grant-rounds" });
  await clock.settle();
  // Asking opens the confirmation and sends nothing.
  expect(posted).toEqual([]);
  await ui.press({ key: "fix-confirm:ask:grant-rounds" });
  await clock.settle();
  expect(posted).toEqual([{ taskId: "ask", runId: "run-1", fixId: "grant-rounds", requestId: "recovery-run-1:review:3-grant-rounds", rounds: 3, sessionId: "s1", cwd: "/repo" }]);
  expect(await ui.find({ type: "Text", text: /Added 3 rounds to "auth-docs"/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Grant 2 more rounds/ })).toBeUndefined();
  await ui.unmount();
});

test("after a rebind the card names the new workflow, waits to start, and shows one history line", async ($, on) => {
  const asked: string[] = [];
  const opened: unknown[] = [];
  const rebound = {
    ...INBOX,
    items: INBOX.items.map((row) =>
      row.taskId === "fix"
        ? {
            ...row,
            run: undefined,
            workflow: { workflowId: "w2", slug: "general-review", version: 1, state: "waiting" },
            history: { slug: "no-mistakes-review", version: 3, outcome: "replaced", round: 15, checks: [{ name: "lint", state: "passed" }] },
          }
        : row,
    ),
  };
  const clock = world(on, asked, opened, (e) => (e.url.includes("/dispatch/inbox") ? rebound : answer(e.url)));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();
  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount(pane(surface));
    expect(await ui.find({ type: "Text", text: /general-review/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /waiting to start/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /Replaced .* after round 15 · 1 passed/ })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /no repairs left/ })).toBeUndefined();
    await ui.unmount();
  }
});

test("a spent run draws the daemon's round figures, as the dashboard counts them", async ($, on) => {
  const asked: string[] = [];
  const opened: unknown[] = [];
  const spent = {
    ...INBOX,
    items: INBOX.items.map((row) =>
      row.taskId === "fix" ? { ...row, run: { ...row.run, step: 15, of: 15, rounds: { used: 16, allowed: 15, left: 0, spent: true, actionable: false } } } : row,
    ),
  };
  const clock = world(on, asked, opened, (e) => (e.url.includes("/dispatch/inbox") ? spent : answer(e.url)));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();
  const ui = await $.ui.mount(pane("terminal"));
  expect(await ui.find({ type: "Text", text: /R16\/15/ })).toBeDefined();
  await ui.unmount();
});

test("Needs you shows the stall and runs the daemon's Cancel and open PR in one press", async ($, on) => {
  const posted: unknown[] = [];
  const fix = { id: "cancel-and-publish", requestId: "cancel-stop", label: "Cancel and open PR", role: "primary",
    input: null, confirmation: null, runnable: true, explanation: "" };
  const run = { ...INBOX.items[1].run, runId: "stalled", status: "waiting_for_pr",
    attention: { need: "stall", stopKey: "stall", since: 0, cause: "waiting for the pull request" }, fixes: [fix] };
  const inbox = { ...INBOX, items: [{ ...INBOX.items[0], state: "blocked", pending: undefined, run }] };
  const clock = world(on, [], [], e => {
    if (e.url.includes("/dispatch/sessions")) return { ...REGISTRATION, keyboardShortcuts: true };
    if (e.url.includes("/dispatch/workflow-fixes")) {
      posted.push(JSON.parse(e.init.body));
      return { ok: true, fixId: fix.id, runId: run.runId, idempotent: false, status: "cancelled", phase: null };
    }
    return e.url.includes("/dispatch/inbox") && !posted.length ? inbox : answer(e.url);
  });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control-inbox", args: "" });
  await clock.settle();
  const ui = await $.ui.mount(pane("terminal"));
  await ui.press({ key: "tab:needs-you" });
  expect(await ui.find({ type: "Text", text: /waiting for the pull request for .+/ })).toBeDefined();
  await ui.press({ key: "fix:ask:cancel-and-publish" });
  await clock.settle();
  expect(posted).toEqual([{ taskId: "ask", runId: "stalled", fixId: fix.id, requestId: fix.requestId, sessionId: "s1", cwd: "/repo" }]);
  expect(await ui.find({ type: "Text", text: /waiting for the pull request/ })).toBeUndefined();
  await ui.unmount();
});
