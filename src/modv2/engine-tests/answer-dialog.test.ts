// @ts-nocheck
// Not part of the repository's type check, as with `inbox.test.ts` beside it: the kit it imports
// (`claude-code/testing`) is the engine's own. The engine type-checks it under `claude plugin test`.
//
// The answer dialog as the engine runs it: `/mission-control-answer` opens Claude Code's own question
// dialog (`$.ui.ask`, raised as a `tool.call` of AskUserQuestion, which the test answers), never a
// poll, and the answer goes to `POST /dispatch/answers`. The hooks registered with `on` stand for the engine and the
// Mission Control daemon, so nothing reaches a real daemon and no model is called. The pure layers
// are covered by `test/modv2-answer-dialog-*.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const DAEMON = "http://127.0.0.1:7317";
const COMMAND = "mission-control-answer";
/** A reply that dismisses the dialog. */
const DISMISS = Symbol("dismiss");
const ACTIVE_POLL_MS = 5_000;
/** The poll policy's quiet interval, the pace a session watches at with nothing shown. */
const QUIET_POLL_MS = 30_000;

const registration = (flags: { answerDialog?: boolean; directAnswers?: boolean }) => ({
  sessionId: "s1",
  repoRoot: null,
  created: true,
  offerLauncher: false,
  counts: { running: 0, waiting: 0 },
  daemonVersion: "0.0.0",
  minModApi: 1,
  dashboardUrl: `${DAEMON}/`,
  ...flags,
});

function question(reviewId: string, changedAt: number, pending: Record<string, unknown> = {}) {
  return {
    taskId: `t-${reviewId}`,
    title: `task ${reviewId}`,
    kind: "ship",
    state: "waiting",
    origin: "dashboard",
    changedAt,
    canMessage: true,
    agent: "claude",
    runtime: "sdk",
    pending: { reviewId, kind: "question", question: `Question ${reviewId}?`, options: ["Keep", "Delete"], allowsText: true, dashboardOnly: false, ...pending },
  };
}

const labels = (n: number) => Array.from({ length: n }, (_, i) => `Option ${i + 1}`);

interface World {
  flags: { answerDialog?: boolean; directAnswers?: boolean };
  items: ReturnType<typeof question>[];
  replies: Array<string | typeof DISMISS>;
  asks: { question: string; header: string; labels: string[]; multiSelect: boolean }[];
  posts: Record<string, unknown>[];
  toasts: string[];
  commands: string[];
  /** Runs as a dialog opens, before its reply: what changes in the daemon while the person reads it. */
  whileOpen: (() => void) | null;
  /** Another session answered first: the daemon refuses this one's answer as already settled. */
  answeredElsewhere: boolean;
  /** Holds the next registration's answer until it settles; the answer carries the flags as they were when asked. */
  holdNextRegistration: Promise<void> | null;
  /** The daemon answers its inbox with an error, so a reader keeps what it last read. */
  inboxDown: boolean;
}

/** The engine beneath the mod, with a daemon whose inbox the test edits and a dialog it answers. */
function world(on: On, flags: World["flags"] = { answerDialog: true, directAnswers: true }) {
  const state: World = { flags, items: [], replies: [], asks: [], posts: [], toasts: [], commands: [], whileOpen: null, answeredElsewhere: false, holdNextRegistration: null, inboxDown: false };
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  on("command.register", (_, e) => {
    state.commands.push(e.name);
    return { value: { command: e.name } };
  });
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: 0 }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("ui.panes", () => ({ value: [] }));
  on("ui.toast", (_, e) => {
    state.toasts.push(e.text);
    return { value: undefined };
  });
  on("tool.call", { tool: "AskUserQuestion" }, (_, e) => {
    const [asked] = e.questions;
    state.asks.push({ question: asked.question, header: asked.header, labels: asked.options.map((option) => option.label), multiSelect: asked.multiSelect });
    const change = state.whileOpen;
    state.whileOpen = null;
    change?.();
    const reply = state.replies.shift();
    if (reply === undefined || reply === DISMISS) return { deny: "dismissed" };
    return { result: { questions: e.questions, answers: { [asked.question]: reply } } };
  });
  on("http.fetch", async (_, e) => {
    const path = e.url.slice(DAEMON.length);
    const reply = (status: number, body: unknown) => ({ value: { status, ok: status === 200, headers: {}, text: JSON.stringify(body) } });
    if (path.startsWith("/dispatch/sessions")) {
      const flags = state.flags;
      const held = state.holdNextRegistration;
      state.holdNextRegistration = null;
      if (held) await held;
      return reply(200, registration(flags));
    }
    if (path.startsWith("/dispatch/inbox")) {
      if (state.inboxDown) return reply(500, { error: "the inbox is down" });
      return reply(200, {
        items: state.items,
        needsYou: state.items.map((item) => item.taskId),
        counts: { waiting: state.items.length, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 },
        slots: { used: 0, ceiling: 4 },
        dashboardOnly: 0,
        ...state.flags,
      });
    }
    if (path.startsWith("/dispatch/answers")) {
      const body = JSON.parse(e.init.body);
      state.posts.push(body);
      if (state.answeredElsewhere) return reply(409, { error: "this review was already settled" });
      // Answered, the question leaves the inbox, as the daemon's next read would show.
      state.items = state.items.filter((item) => item.pending.reviewId !== body.reviewId);
      const sent = body.option ?? (body.options ? body.options.join(", ") : body.text);
      return reply(200, { reviewId: body.reviewId, taskId: body.taskId, sent, at: 1 });
    }
    if (path.startsWith("/dispatch/residents")) return reply(200, { residents: [] });
    return reply(404, { error: "no route" });
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  return { clock, state };
}

/** The band above the prompt, where the banner's Health row carries the Answer button. */
const BAND = { plugin: "mission-controller", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 8, bodyColumns: 120, scroll: { offset: 0, bodyRows: 8 }, view: {} } } as const;

/** Starts the session; nothing opens until the command runs. */
async function start($, clock) {
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
}

/** Runs `/mission-control-answer` and lets every dialog it opens play out. */
async function answer($, clock) {
  const ran = await $.command.run({ command: COMMAND, args: "" });
  await clock.settle();
  return ran;
}

/** The answer each test sends, without the session the mod adds. */
const answerOf = (post: Record<string, unknown>) => {
  const { sessionId: _s, cwd: _c, ...rest } = post;
  return rest;
};

test("a new question opens nothing by itself; the command opens it, recommended first, and sends the bare label", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  state.items = [question("r1", 1, { recommended: "Delete" })];
  await clock.advance(ACTIVE_POLL_MS * 2);
  await clock.settle();
  expect(state.asks).toHaveLength(0);
  expect(state.commands).toContain(COMMAND);

  state.replies = ["Delete (Recommended)"];
  const ran = await answer($, clock);
  expect(ran.text).toBe("Opening 1 question.");
  expect(state.asks).toHaveLength(1);
  expect(state.asks[0]).toEqual({ question: "task r1\n\nQuestion r1?", header: "task r1", labels: ["Delete (Recommended)", "Keep"], multiSelect: false });
  expect(state.posts.map(answerOf)).toEqual([{ action: "answer", taskId: "t-r1", reviewId: "r1", option: "Delete" }]);
  expect(state.posts[0].sessionId).toBe("s1");
  expect(state.toasts).toContain("Sent to task r1: Delete");
});

test("the command opens several one at a time, oldest first; a dismissed one stays and the next run reopens it", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  state.items = [question("late", 20), question("early", 10)];
  state.replies = [DISMISS, "Keep"];
  const ran = await answer($, clock);
  expect(ran.text).toBe("Opening 2 questions, oldest first.");
  expect(state.asks.map((ask) => ask.question)).toEqual(["task early\n\nQuestion early?", "task late\n\nQuestion late?"]);
  expect(state.posts.map(answerOf)).toEqual([{ action: "answer", taskId: "t-late", reviewId: "late", option: "Keep" }]);

  await clock.advance(ACTIVE_POLL_MS);
  await clock.settle();
  expect(state.asks).toHaveLength(2);

  state.replies = ["Delete"];
  expect((await answer($, clock)).text).toBe("Opening 1 question.");
  expect(state.asks).toHaveLength(3);
  expect(state.posts.map(answerOf).at(-1)).toEqual({ action: "answer", taskId: "t-early", reviewId: "early", option: "Delete" });
});

test("single select pages 5, 7, 10 and 12 options, three and More options a page, and sends the pick on any page", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  const cases = [
    { n: 5, pages: [["Option 1", "Option 2", "Option 3", "More options (2 more)"], ["Option 4", "Option 5"]] },
    { n: 7, pages: [["Option 1", "Option 2", "Option 3", "More options (4 more)"], ["Option 4", "Option 5", "Option 6", "Option 7"]] },
    { n: 10, pages: [["Option 1", "Option 2", "Option 3", "More options (7 more)"], ["Option 4", "Option 5", "Option 6", "More options (4 more)"], ["Option 7", "Option 8", "Option 9", "Option 10"]] },
    { n: 12, pages: [["Option 1", "Option 2", "Option 3", "More options (7 more)"], ["Option 4", "Option 5", "Option 6", "More options (4 more)"], ["Option 7", "Option 8", "Option 9", "Option 10"]] },
  ];
  for (const { n, pages } of cases) {
    const before = state.asks.length;
    const last = pages.at(-1).at(-1);
    state.replies = [...pages.slice(0, -1).map((page) => page.at(-1)), last];
    state.items = [question(`single-${n}`, n, { options: labels(n) })];
    await answer($, clock);
    expect(state.asks.slice(before).map((ask) => ask.labels)).toEqual(pages);
    expect(state.posts.map(answerOf).at(-1)).toEqual({ action: "answer", taskId: `t-single-${n}`, reviewId: `single-${n}`, option: last });
    if (n > 10) expect(state.asks.at(-1).question).toMatch(/2 more options are in the dashboard\./);
  }
});

test("multi select keeps picks across pages for 5, 7, 10 and 12 options and sends every pick", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  const cases = [
    { n: 5, replies: ["Option 1, More options (2 more)", "Option 5"], sent: ["Option 1", "Option 5"] },
    { n: 7, replies: ["Option 2, Option 3, More options (4 more)", "Option 4, Option 7"], sent: ["Option 2", "Option 3", "Option 4", "Option 7"] },
    { n: 10, replies: ["Option 1, More options (7 more)", "More options (4 more)", "Option 10"], sent: ["Option 1", "Option 10"] },
    { n: 12, replies: ["More options (7 more)", "Option 6, More options (4 more)", "Option 8, Option 9"], sent: ["Option 6", "Option 8", "Option 9"] },
  ];
  for (const { n, replies, sent } of cases) {
    const before = state.asks.length;
    state.replies = [...replies];
    state.items = [question(`multi-${n}`, n, { options: labels(n), multiSelect: true, dashboardOnly: true })];
    await answer($, clock);
    expect(state.asks.slice(before).every((ask) => ask.multiSelect)).toBe(true);
    expect(state.asks.slice(before)).toHaveLength(replies.length);
    expect(state.posts.map(answerOf).at(-1)).toEqual({ action: "answer", taskId: `t-multi-${n}`, reviewId: `multi-${n}`, options: sent });
  }
});

test("dismissing mid-paging sends nothing, and the next run starts the question again from page one", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  state.items = [question("paged", 1, { options: labels(7) })];
  state.replies = ["More options (4 more)", DISMISS];
  await answer($, clock);
  expect(state.asks).toHaveLength(2);
  expect(state.posts).toHaveLength(0);
  state.replies = ["Option 2"];
  await answer($, clock);
  expect(state.asks[2].labels).toEqual(["Option 1", "Option 2", "Option 3", "More options (4 more)"]);
  expect(state.posts.map(answerOf)).toEqual([{ action: "answer", taskId: "t-paged", reviewId: "paged", option: "Option 2" }]);
});

test("typed words are sent, and a free-text question asks for them beside Skip for now and Open in dashboard", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  state.items = [question("opt", 1), question("free", 2, { options: undefined })];
  state.replies = ["archive it instead", "ship it on Friday"];
  await answer($, clock);
  expect(state.asks[1].labels).toEqual(["Skip for now", "Open in dashboard"]);
  expect(state.asks[1].question).toMatch(/Answer in your own words\.$/);
  expect(state.posts.map(answerOf)).toEqual([
    { action: "answer", taskId: "t-opt", reviewId: "opt", text: "archive it instead" },
    { action: "answer", taskId: "t-free", reviewId: "free", text: "ship it on Friday" },
  ]);
});

test("a question settled elsewhere while its dialog is open sends nothing and says so", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  state.items = [question("r1", 1)];
  state.whileOpen = () => { state.items = []; };
  state.replies = ["Keep"];
  await answer($, clock);
  expect(state.posts).toHaveLength(0);
  expect(state.toasts).toContain('Already answered elsewhere, or withdrawn: "task r1". Nothing was sent.');
});

test("a question another session answered first says so in one line instead of the daemon's refusal", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  state.items = [question("r1", 1)];
  state.replies = ["Keep"];
  state.answeredElsewhere = true;
  await answer($, clock);
  expect(state.posts).toHaveLength(1);
  expect(state.toasts).toContain('Already answered elsewhere, or withdrawn: "task r1". Nothing was sent.');
  expect(state.toasts.some((text) => /already settled/.test(text))).toBe(false);
});

test("a plan and a dashboard-only form are listed with their links in the command's output, never asked", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  state.items = [
    question("plan", 1, { kind: "plan", options: undefined, revisionHash: "a".repeat(64), link: "/?plan=p1&revision=2" }),
    question("form", 2, { kind: "plan-decisions", options: undefined, dashboardOnly: true, decisions: 3 }),
  ];
  const ran = await answer($, clock);
  expect(state.asks).toHaveLength(0);
  expect(ran.text).toContain('"task plan" needs you in the dashboard: http://127.0.0.1:7317/?plan=p1&revision=2');
  expect(ran.text).toContain('"task form" needs you in the dashboard: http://127.0.0.1:7317/');
});

test("the command with nothing waiting says so", async ($, on) => {
  const { clock } = world(on);
  await start($, clock);
  expect((await answer($, clock)).text).toBe("Nothing needs you right now.");
});

test("with the preview off nothing opens and the command is not declared", async ($, on) => {
  const { clock, state } = world(on, { answerDialog: false, directAnswers: true });
  await start($, clock);
  state.items = [question("r1", 1)];
  await clock.advance(ACTIVE_POLL_MS);
  await clock.settle();
  expect(state.asks).toHaveLength(0);
  expect(state.commands).not.toContain(COMMAND);
});

test("with Direct decision answers off the command still opens, and says once that typed answers may be refused", async ($, on) => {
  const { clock, state } = world(on, { answerDialog: true, directAnswers: false });
  await start($, clock);
  state.items = [question("r1", 1)];
  state.replies = [DISMISS];
  const first = await answer($, clock);
  expect(first.text).toBe("Opening 1 question.\nTyped answers may be refused until Direct decision answers is on (Settings > Feature flags).");
  expect(state.asks).toHaveLength(1);
  state.replies = [DISMISS];
  expect((await answer($, clock)).text).toBe("Opening 1 question.");
  expect(state.toasts.filter((text) => /Direct decision answers/.test(text))).toHaveLength(0);
});

test("the banner's Answer button counts what the command would open, and a press opens them as the command does", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  state.items = [question("r1", 1), question("r2", 2)];
  await clock.advance(ACTIVE_POLL_MS);
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  const button = await ui.find({ key: "answer" });
  expect(button?.props).toMatchObject({ label: "a Answer 2", hotkey: "a" });
  expect(button?.props.dimColor).toBeUndefined();
  expect(state.asks).toHaveLength(0);

  state.replies = ["Keep", DISMISS];
  await ui.press({ key: "answer" });
  await clock.settle();
  expect(state.toasts).toContain("Opening 2 questions, oldest first.");
  expect(state.asks.map((ask) => ask.header)).toEqual(["task r1", "task r2"]);
  expect(state.posts.map(answerOf)).toEqual([{ action: "answer", taskId: "t-r1", reviewId: "r1", option: "Keep" }]);
  await ui.unmount();
});

test("with nothing waiting the Answer button stays, quiet, and a press says nothing needs you", async ($, on) => {
  const { clock, state } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  const button = await ui.find({ key: "answer" });
  expect(button?.props).toMatchObject({ label: "a Answer", dimColor: true });
  await ui.press({ key: "answer" });
  await clock.settle();
  expect(state.toasts).toContain("Nothing needs you right now.");
  expect(state.asks).toHaveLength(0);
  await ui.unmount();
});

test("with the preview off the banner has no Answer button, and keeps its inbox toggle", async ($, on) => {
  const { clock } = world(on, { answerDialog: false, directAnswers: true });
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ key: "inbox-toggle" })).toBeDefined();
  expect(await ui.find({ key: "answer" })).toBeUndefined();
  await ui.unmount();
});

test("the preview turned on mid-session is noticed with the banner hidden, which declares the command", async ($, on) => {
  const { clock, state } = world(on, { answerDialog: false, directAnswers: true });
  state.replies = ["Keep"];
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-control", args: "off", origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 100 } });
  await clock.settle();
  expect(state.commands).not.toContain(COMMAND);

  state.flags = { answerDialog: true, directAnswers: true };
  await clock.advance(QUIET_POLL_MS);
  await clock.settle();
  expect(state.commands).toContain(COMMAND);

  state.items = [question("r1", 1)];
  await clock.advance(QUIET_POLL_MS);
  await clock.settle();
  expect(state.asks).toHaveLength(0);
  await answer($, clock);
  expect(state.posts.map(answerOf)).toEqual([{ action: "answer", taskId: "t-r1", reviewId: "r1", option: "Keep" }]);
});

test("a registration answered after its wiring was replaced does not turn the new wiring's preview off", async ($, on) => {
  const { clock, state } = world(on, { answerDialog: false, directAnswers: true });
  let release = () => undefined;
  state.holdNextRegistration = new Promise((resolve) => { release = resolve; });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  // The session ends and starts again while its first registration, asked with the preview off, is unanswered.
  await $.session.end({ reason: "prompt_input_exit", sessionId: "s1", resume: { id: "s1" } });
  state.flags = { answerDialog: true, directAnswers: true };
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(state.commands).toContain(COMMAND);

  release();
  await clock.settle();
  // The command's own read fails, so it goes by the flags the registrations left: the new one's.
  state.inboxDown = true;
  const ran = await $.command.run({ command: COMMAND, args: "" });
  expect(ran.text).toBe("Nothing needs you right now.");
});

test("the preview turned off mid-session leaves the command declared, and it says the preview is off", async ($, on) => {
  const { clock, state } = world(on);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(state.commands).toContain(COMMAND);
  state.flags = { answerDialog: false, directAnswers: true };
  state.items = [question("r1", 1)];
  await clock.advance(ACTIVE_POLL_MS);
  await clock.settle();
  const ran = await $.command.run({ command: COMMAND, args: "" });
  expect(ran.text).toMatch(/^Answer in Claude Code is off\./);
  expect(state.asks).toHaveLength(0);
});
