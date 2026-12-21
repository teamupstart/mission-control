// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// The agent setup row above the prompt as the engine runs it (`docs/repo-setup.md`, plan
// `docs/plans/repo-setup-detection-and-nudge`, section 4.5): drawn from the registration answer's
// `repoSetup` block, under the banner, never while the start dialog is open, its three choices
// posted to `POST /dispatch/repo-setup` with each answer's receipt toasted. The row's state, its
// line fitting and the reply reading are covered by `test/modv2-repo-setup-row.test.ts`.
//
// This file is copied beside the bundle on its own, so it cannot import the shared fakes in
// `test/helpers/home-dispatch-fakes.ts`; the answers below are those fakes' shapes, written out, and
// the receipts are `repoSetupReceipt`'s words for this repository.
import type { On } from "claude-code";
import { expect, test } from "claude-code/testing";
import { mock } from "claude-code/testing";

const DAEMON = "http://127.0.0.1:7317";
const REPO = "mission-control";
const LINE = `${REPO} is not set up for agents: no AGENTS.md · no memory index`;
const BLOCK = { repoName: REPO, reasons: ["no-agents-md", "no-memory-index"], line: LINE };
const REGISTRATION = {
  sessionId: "s1",
  repoRoot: `/work/${REPO}`,
  created: true,
  offerLauncher: false,
  launcherMenu: true,
  counts: { running: 0, waiting: 0 },
  daemonVersion: "0.0.0",
  minModApi: 1,
  dashboardUrl: DAEMON,
};
const NO_STATES = { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 };
const INBOX = { items: [], needsYou: [], counts: NO_STATES, slots: { used: 0, ceiling: 4 }, dashboardOnly: 0 };
const TASK = { id: "t-setup", title: `Agent setup for ${REPO}` };

const RECEIPTS = {
  filed: `Started "${TASK.title}".`,
  existing: `Agent setup for ${REPO} is already open: "${TASK.title}".`,
  later: `Not now: the agent setup note for ${REPO} is hidden for 7 days.`,
  never: `Agent setup will not be suggested for ${REPO} again. Ask again from Settings > Dispatch.`,
  openPr: `An earlier agent setup pull request for ${REPO} is still open: https://github.com/acme/${REPO}/pull/7`,
  unavailable: `Agent setup could not start for ${REPO}: start is not available in this build.`,
};
const answered = (choice: string, outcome: string, receipt: string, task?: object) => ({ status: 200, body: { choice, outcome, receipt, ...(task ? { task } : {}) } });
/** What the daemon answers each choice with, as phase 1 and 2 word it. */
const ANSWERS = {
  start: answered("start", "filed", RECEIPTS.filed, TASK),
  later: answered("later", "recorded", RECEIPTS.later),
  never: answered("never", "recorded", RECEIPTS.never),
};

/** A daemon answer the test lets go of: `reached` once the mod asks, the answer once `release` is called. */
function gate() {
  let reach: () => void = () => undefined;
  let release: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { reached, released, reach, release };
}
type Gate = ReturnType<typeof gate>;

const BAND = { plugin: "mission-controller", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 24, bodyColumns: 100, scroll: { offset: 0, bodyRows: 24 }, view: {} } } as const;

/**
 * The engine and the daemon beneath the mod. `daemon.registration` is what every registration
 * answers (with the session id it was sent), `daemon.choice` what `POST /dispatch/repo-setup`
 * answers (`"down"` throws, as a daemon that is not running does). `seen.choices` records each body
 * posted there, `seen.toasts` every toast.
 */
function world(on: On, registration: object = { ...REGISTRATION, repoSetup: BLOCK }) {
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  const daemon = {
    registration,
    /** `"down"` throws before the daemon records anything; `"lost"` records the choice, then throws, as an answer lost on its way back does. */
    choice: (choice: string) => ANSWERS[choice] as { status: number; body: unknown } | "down" | "lost",
    /** When set, `POST /dispatch/repo-setup` waits for the test to release it. */
    hold: null as Gate | null,
    /** When set, the next registration waits for the test to release it, then answers as usual. */
    holdRegistration: null as Gate | null,
    /** What `POST /dispatch/repo-setup/pending` answers: the block by default, `"down"` throws. */
    pending: (() => ({ status: 200, body: { repoSetup: BLOCK } })) as () => { status: number; body: unknown } | "down",
    /** When set, the pending read waits for the test to release it. */
    holdPending: null as Gate | null,
  };
  /** `recorded` is each choice the daemon recorded, whether or not its answer reached the mod. */
  const seen = { choices: [] as { sessionId: string; choice: string }[], recorded: [] as string[], toasts: [] as string[], registrations: [] as string[], pendingReads: [] as unknown[] };

  on("ui.log", () => ({ value: undefined }));
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("tool.register", (_, e) => ({ value: { tool: `mcp__mission-controller__${e.name}` } }));
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: 0 }));
  on("session.cwd", () => ({ value: `/work/${REPO}` }));
  on("ui.panes", () => ({ value: [] }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("ui.toast", (_, e) => {
    seen.toasts.push(e.text);
    return { value: undefined };
  });
  on("prompt.read", () => ({ value: { text: "", cursor: 0 } }));
  on("http.fetch", async (_, e) => {
    const path = e.url.slice(DAEMON.length);
    const body = e.init?.body ? JSON.parse(e.init.body) : undefined;
    const reply = (status: number, value: unknown) => ({ value: { status, ok: status === 200, headers: {}, text: JSON.stringify(value) } });
    if (path === "/dispatch/repo-setup/pending") {
      seen.pendingReads.push(body);
      if (daemon.holdPending) {
        daemon.holdPending.reach();
        await daemon.holdPending.released;
      }
      const answer = daemon.pending();
      if (answer === "down") throw new Error("connect ECONNREFUSED 127.0.0.1:7317");
      return reply(answer.status, answer.body);
    }
    if (path === "/dispatch/repo-setup") {
      seen.choices.push(body);
      if (daemon.hold) {
        daemon.hold.reach();
        await daemon.hold.released;
      }
      const answer = daemon.choice(body.choice);
      if (answer === "down") throw new Error("connect ECONNREFUSED 127.0.0.1:7317");
      seen.recorded.push(body.choice);
      if (answer === "lost") throw new Error("no answer within 10000ms");
      return reply(answer.status, answer.body);
    }
    if (path.startsWith("/dispatch/sessions")) {
      seen.registrations.push(body.sessionId);
      const held = daemon.holdRegistration;
      if (held) {
        daemon.holdRegistration = null;
        held.reach();
        await held.released;
      }
      return reply(200, { ...daemon.registration, sessionId: body.sessionId });
    }
    if (path.startsWith("/dispatch/inbox")) return reply(200, INBOX);
    return reply(200, { residents: [] });
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  on("prompt.submit", (_, e) => ({ text: e.text }));
  return { clock, seen, daemon };
}

async function start($, clock) {
  await $.session.start({ cwd: `/work/${REPO}`, surface: "terminal", isInteractive: true });
  await clock.settle();
}

const rowLine = (ui) => ui.find({ type: "Text", text: LINE });

/** Presses one of the row's choices, as its key (s, h, n) or a click does. */
async function choose(ui, clock, choice: "start" | "later" | "never") {
  await ui.press({ key: `repo-setup:${choice}` });
  await clock.settle();
}

test("the row draws from the registration answer: the daemon's line and the three choices on s, h and n", async ($, on) => {
  const { clock } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(await rowLine(ui)).toBeDefined();
  const buttons = await ui.findAll({ type: "Button" });
  const row = buttons.filter((b) => String(b.key).startsWith("repo-setup:"));
  expect(row.map((b) => [b.key, b.props.hotkey, b.props.label])).toEqual([
    ["repo-setup:start", "s", "s Start agent setup"],
    ["repo-setup:later", "h", "h Not now (7 days)"],
    ["repo-setup:never", "n", "n Never for this repository"],
  ]);
  // The banner's own keys are left alone: its launcher toggle keeps l.
  expect(buttons.find((b) => b.key === "launcher-toggle")?.props.hotkey).toBe("l");
  await ui.unmount();
});

const LABELS = ["s Start agent setup", "h Not now (7 days)", "n Never for this repository"];
/**
 * The band the line and the three buttons need side by side on the terminal: the row's padding (2),
 * the line, and for each button a gap (2) and `[ label ]` (its label and 4). Every character here is
 * one column wide.
 */
const BOUNDARY = 2 + LINE.length + LABELS.reduce((sum, label) => sum + 2 + label.length + 4, 0);
const band = (bodyColumns: number) => ({ ...BAND, props: { ...BAND.props, bodyColumns } });
const keyOfPart = (part) => part?.props?.key ?? part?.key;
const labelOfPart = (part) => part?.props?.label;

/** The band the three buttons need on one line: padding, the three `[ label ]`, two gaps. */
const BUTTONS_FIT = 2 + LABELS.reduce((sum, label) => sum + label.length + 4, 0) + 2 * 2;
const BUTTON_KEYS = ["repo-setup:start", "repo-setup:later", "repo-setup:never"];

/**
 * The row as drawn at `columns`: its own direction and wrap, then each part as `line` (the Text,
 * which keeps no key once drawn), `break` (a full-width, zero-height Box) or the Button's key.
 */
async function drawnRowAt($, columns: number) {
  const ui = await $.ui.mount(band(columns));
  const row = await ui.find({ key: "repo-setup" });
  const parts = row?.children ?? [];
  const drawn = {
    flexDirection: row?.props.flexDirection,
    flexWrap: row?.props.flexWrap,
    parts: parts.map((part) => (part?.type === "Text" ? "line" : part?.type === "Box" ? "break" : keyOfPart(part))),
    lineText: JSON.stringify(parts[0]),
    labels: parts.filter((part) => part?.type === "Button").map(labelOfPart),
    breaks: parts.filter((part) => part?.type === "Box").map((part) => [part.props.width, part.props.height]),
  };
  await ui.unmount();
  return drawn;
}

test("at the boundary the row is one flex row: the whole line, then all three buttons beside it", async ($, on) => {
  const { clock } = world(on);
  await start($, clock);
  const drawn = await drawnRowAt($, BOUNDARY);
  expect([drawn.flexDirection, drawn.flexWrap]).toEqual(["row", "wrap"]);
  expect(drawn.parts).toEqual(["line", ...BUTTON_KEYS]);
  expect(drawn.lineText).toContain(LINE);
  expect(drawn.labels).toEqual(LABELS);
});

test("one column narrower, the same flex row wraps all three buttons together under the whole line", async ($, on) => {
  const { clock } = world(on);
  await start($, clock);
  for (const columns of [BOUNDARY - 1, 100, BUTTONS_FIT]) {
    const drawn = await drawnRowAt($, columns);
    expect([drawn.flexDirection, drawn.flexWrap], `${columns}`).toEqual(["row", "wrap"]);
    expect(drawn.parts, `${columns}`).toEqual(["line", "break", ...BUTTON_KEYS]);
    expect(drawn.lineText, `${columns}`).toContain(LINE);
    expect(drawn.lineText, `${columns}`).not.toContain("…");
    expect(drawn.labels, `${columns}`).toEqual(LABELS);
    expect(drawn.breaks, `${columns}`).toEqual([["100%", 0]]);
  }
});

test("narrower than the three buttons, the buttons themselves wrap where the next no longer fits, labels full", async ($, on) => {
  const { clock } = world(on);
  await start($, clock);
  // The nearest width where all three still fit on one line is above; one column under it Never wraps.
  const oneUnder = await drawnRowAt($, BUTTONS_FIT - 1);
  expect([oneUnder.flexDirection, oneUnder.flexWrap]).toEqual(["row", "wrap"]);
  expect(oneUnder.parts).toEqual(["line", "break", "repo-setup:start", "repo-setup:later", "break", "repo-setup:never"]);
  expect(oneUnder.labels).toEqual(LABELS);
  expect(oneUnder.lineText).toContain(LINE);
  const narrow = await drawnRowAt($, 40);
  expect(narrow.parts).toEqual(["line", "break", "repo-setup:start", "break", "repo-setup:later", "break", "repo-setup:never"]);
  expect(narrow.labels).toEqual(LABELS);
  expect(narrow.lineText).toContain(LINE);
  expect(narrow.breaks).toEqual([["100%", 0], ["100%", 0], ["100%", 0]]);
});

/** A registration whose setup view missed the daemon's 500 ms deadline: no block yet, one read to make. */
const PENDING_REGISTRATION = { ...REGISTRATION, repoSetupPending: true };

test("a registration answered repoSetupPending: the mod reads it once for this session, and the row draws from its block", async ($, on) => {
  const { clock, seen } = world(on, PENDING_REGISTRATION);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(seen.pendingReads).toEqual([{ sessionId: "s1" }]);
  expect(await rowLine(ui)).toBeDefined();
  // The row is the same row a registration's block draws: pressing it posts and toasts as usual.
  await choose(ui, clock, "later");
  expect(seen.choices).toEqual([{ sessionId: "s1", choice: "later" }]);
  expect(seen.toasts).toContain(RECEIPTS.later);
  expect(seen.pendingReads.length).toBe(1);
  await ui.unmount();
});

test("a pending read answered with no block (the view says hide, has not finished, or expired): no row, and no second read", async ($, on) => {
  const { clock, seen, daemon } = world(on, PENDING_REGISTRATION);
  daemon.pending = () => ({ status: 200, body: {} });
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(await rowLine(ui)).toBeUndefined();
  expect(await ui.find({ key: "repo-setup" })).toBeUndefined();
  // A later registration answered pending again reads nothing more: the read is made once.
  await dispatchInbox($);
  await clock.settle();
  expect(seen.pendingReads).toEqual([{ sessionId: "s1" }]);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

test("a pending read that gets no answer draws no row and toasts nothing", async ($, on) => {
  const { clock, seen, daemon } = world(on, PENDING_REGISTRATION);
  daemon.pending = () => "down";
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(seen.pendingReads.length).toBe(1);
  expect(await rowLine(ui)).toBeUndefined();
  expect(seen.toasts.filter((t) => /agent setup|Agent setup/.test(t))).toEqual([]);
  await ui.unmount();
});

test("a pending read that finds the preview off draws no row and toasts nothing", async ($, on) => {
  const { clock, seen, daemon } = world(on, PENDING_REGISTRATION);
  daemon.pending = () => ({ status: 404, body: { error: "This feature is disabled.", feature: "repo-setup" } });
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(seen.pendingReads.length).toBe(1);
  expect(await rowLine(ui)).toBeUndefined();
  expect(seen.toasts.filter((t) => /agent setup|Agent setup/.test(t))).toEqual([]);
  await ui.unmount();
});

test("the first prompt while the pending read is on its way: the block that arrives after it draws no row", async ($, on) => {
  const { clock, seen, daemon } = world(on, PENDING_REGISTRATION);
  const held = gate();
  daemon.holdPending = held;
  await $.session.start({ cwd: `/work/${REPO}`, surface: "terminal", isInteractive: true });
  await held.reached;
  await $.prompt.submit({ text: "fix the flaky test", origin: { kind: "composer" } });
  held.release();
  await clock.settle();
  expect(seen.pendingReads).toEqual([{ sessionId: "s1" }]);
  const ui = await $.ui.mount(BAND);
  expect(await rowLine(ui)).toBeUndefined();
  expect(await ui.find({ key: "repo-setup" })).toBeUndefined();
  await ui.unmount();
});

test("no block, no row", async ($, on) => {
  const { clock } = world(on, REGISTRATION);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(await rowLine(ui)).toBeUndefined();
  expect(await ui.find({ key: "repo-setup" })).toBeUndefined();
  await ui.unmount();
});

test("never while the start dialog is open; drawn once it closes", async ($, on) => {
  const { clock } = world(on, { ...REGISTRATION, offerLauncher: true, repoSetup: BLOCK });
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeDefined();
  expect(await rowLine(ui)).toBeUndefined();
  await ui.press({ key: "launcher:chat" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();
  expect(await rowLine(ui)).toBeDefined();
  await ui.unmount();
});

for (const choice of ["start", "later", "never"] as const) {
  test(`${choice} posts its choice for this session, toasts the receipt and leaves`, async ($, on) => {
    const { clock, seen } = world(on);
    await start($, clock);
    const ui = await $.ui.mount(BAND);
    await choose(ui, clock, choice);
    expect(seen.choices).toEqual([{ sessionId: "s1", choice }]);
    expect(seen.toasts).toContain(ANSWERS[choice].body.receipt);
    expect(await rowLine(ui)).toBeUndefined();
    await ui.unmount();
  });
}

/** The toast for a choice whose outcome is unknown: it never says nothing changed. */
const unknownOutcome = (why: string) => `Agent setup for ${REPO}: ${why}, so the choice may or may not have been recorded. Press the key again to find out; a choice already recorded is not recorded twice.`;

test("a daemon that does not answer leaves the row for another press, which then posts again and leaves", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  daemon.choice = () => "down";
  await choose(ui, clock, "later");
  expect(seen.toasts).toContain(unknownOutcome("Mission Control did not answer"));
  expect(await rowLine(ui)).toBeDefined();
  daemon.choice = (c) => ANSWERS[c];
  await choose(ui, clock, "later");
  expect(seen.choices.map((c) => c.choice)).toEqual(["later", "later"]);
  expect(seen.toasts).toContain(RECEIPTS.later);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

test("a choice the daemon recorded before its answer was lost is never reported as not changed, and pressing again settles it", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  daemon.choice = () => "lost";
  await choose(ui, clock, "never");
  // The daemon has the choice, but the mod never heard back.
  expect(seen.recorded).toEqual(["never"]);
  expect(seen.toasts).toContain(unknownOutcome("Mission Control did not answer"));
  expect(seen.toasts.some((t) => /not changed/.test(t))).toBe(false);
  expect(await rowLine(ui)).toBeDefined();
  // A repeated Never keeps the first never_at (plan 4.2), so the second press only reports it.
  daemon.choice = (c) => ANSWERS[c];
  await choose(ui, clock, "never");
  expect(seen.choices.map((c) => c.choice)).toEqual(["never", "never"]);
  expect(seen.toasts).toContain(RECEIPTS.never);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

test("a refused token is a failure that says so, and the row stays for another press", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  daemon.choice = () => ({ status: 401, body: { error: "unauthorized" } });
  await choose(ui, clock, "later");
  expect(seen.toasts).toContain(`Agent setup for ${REPO} was not changed: Mission Control refused this session's token. Press the key again to retry.`);
  expect(await rowLine(ui)).toBeDefined();
  daemon.choice = (c) => ANSWERS[c];
  await choose(ui, clock, "later");
  expect(seen.choices.map((c) => c.choice)).toEqual(["later", "later"]);
  expect(seen.toasts).toContain(RECEIPTS.later);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

test("a key pressed while a choice is on its way posts nothing more; the answer then ends the row", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  const held = gate();
  daemon.hold = held;
  // The press settles only with the work it started, which waits on the held answer.
  const first = ui.press({ key: "repo-setup:later" });
  await held.reached;
  await ui.press({ key: "repo-setup:never" });
  await ui.press({ key: "repo-setup:later" });
  expect(seen.choices).toEqual([{ sessionId: "s1", choice: "later" }]);
  expect(seen.toasts.filter((t) => /Agent setup|Not now/.test(t))).toEqual([]);
  expect(await rowLine(ui)).toBeDefined();
  held.release();
  await first;
  await clock.settle();
  expect(seen.choices).toEqual([{ sessionId: "s1", choice: "later" }]);
  expect(seen.toasts).toContain(RECEIPTS.later);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

test("a server error with no receipt is an unknown outcome too, named by its status", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  daemon.choice = () => ({ status: 500, body: { error: "boom" } });
  await choose(ui, clock, "never");
  expect(seen.toasts).toContain(unknownOutcome("Mission Control answered HTTP 500 with no receipt"));
  expect(await rowLine(ui)).toBeDefined();
  await ui.unmount();
});

test("a 409 open-pr refusal toasts its receipt and the row leaves", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  daemon.choice = () => ({ status: 409, body: { error: "open pull request", kind: "open-pr", url: `https://github.com/acme/${REPO}/pull/7`, receipt: RECEIPTS.openPr } });
  await choose(ui, clock, "start");
  expect(seen.toasts).toContain(RECEIPTS.openPr);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

test("a 503 toasts the unavailable receipt and the row leaves", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  daemon.choice = () => ({ status: 503, body: { error: "start is not available in this build", kind: "unavailable", receipt: RECEIPTS.unavailable } });
  await choose(ui, clock, "start");
  expect(seen.toasts).toContain(RECEIPTS.unavailable);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

test("the preview turned off under the row says so and the row leaves", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  daemon.choice = () => ({ status: 404, body: { error: "not found", feature: "repo-setup" } });
  await choose(ui, clock, "later");
  expect(seen.toasts.some((t) => /Agent setup prompts are turned off/.test(t))).toBe(true);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

test("the person's first prompt ends the row; a slash command or a prompt that is not theirs does not", async ($, on) => {
  const { clock } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  await $.prompt.submit({ text: "/mission-control-inbox", origin: { kind: "composer" }, command: { name: "mission-control-inbox", args: "" } }).catch(() => undefined);
  await clock.settle();
  expect(await rowLine(ui)).toBeDefined();
  // A scheduled task's prompt is not the person starting work, by the launcher's own test (`isPersonReply`).
  await $.prompt.submit({ text: "the nightly check", origin: { kind: "scheduled-trigger" } });
  await clock.settle();
  expect(await rowLine(ui)).toBeDefined();
  await $.prompt.submit({ text: "fix the flaky test", origin: { kind: "composer" } });
  await clock.settle();
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

// `/mission-control-dispatch inbox` registers this session again, as the poller's next round does.
const dispatchInbox = ($) => $.command.run({ command: "mission-control-dispatch", args: "inbox", origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 100 } });

test("a first prompt sent before the registration answered: the block that then arrives draws no row", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  const held = gate();
  daemon.holdRegistration = held;
  await $.session.start({ cwd: `/work/${REPO}`, surface: "terminal", isInteractive: true });
  await held.reached;
  // The person starts work while the daemon is still deciding.
  await $.prompt.submit({ text: "fix the flaky test", origin: { kind: "composer" } });
  held.release();
  await clock.settle();
  expect(seen.registrations.length).toBeGreaterThan(0);
  const ui = await $.ui.mount(BAND);
  expect(await rowLine(ui)).toBeUndefined();
  expect(await ui.find({ key: "repo-setup" })).toBeUndefined();
  await ui.unmount();
});

test("once gone, a later registration that carries a block does not draw the row again", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  await $.prompt.submit({ text: "fix the flaky test", origin: { kind: "composer" } });
  await clock.settle();
  const before = seen.registrations.length;
  // `/mission-control-dispatch inbox` registers again, and the daemon answers with the block.
  await dispatchInbox($);
  await clock.settle();
  expect(seen.registrations.length).toBeGreaterThan(before);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

test("once a choice was answered, a later registration that carries a block does not draw it again either", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  await choose(ui, clock, "later");
  const before = seen.registrations.length;
  await dispatchInbox($);
  await clock.settle();
  expect(seen.registrations.length).toBeGreaterThan(before);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

test("dashboard first: a Start filed there between renders leaves the row, and s then toasts the existing receipt", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(await rowLine(ui)).toBeDefined();
  // `POST /api/repos/setup` filed the task from the dashboard: the daemon now answers with it.
  daemon.registration = REGISTRATION;
  daemon.choice = () => answered("start", "existing", RECEIPTS.existing, TASK);
  const again = await $.ui.mount(BAND);
  expect(await rowLine(again)).toBeDefined();
  await choose(again, clock, "start");
  expect(seen.choices).toEqual([{ sessionId: "s1", choice: "start" }]);
  expect(seen.toasts).toContain(RECEIPTS.existing);
  expect(await rowLine(again)).toBeUndefined();
  await again.unmount();
  await ui.unmount();
});

test("a later registration without the block (a dashboard choice made after the row was drawn) does not withdraw it: it stays, and a key pressed on it still posts and toasts", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(await rowLine(ui)).toBeDefined();
  // A Never chosen in the dashboard: from now on the daemon answers this session's registrations
  // without the block. `/mission-control-dispatch inbox` makes the mod register again, so that
  // answer reaches the mod before anything is pressed.
  daemon.registration = REGISTRATION;
  const before = seen.registrations.length;
  await dispatchInbox($);
  await clock.settle();
  expect(seen.registrations.length).toBeGreaterThan(before);
  expect(seen.registrations.at(-1)).toBe("s1");
  // The row read the block once, at registration: a later answer without it leaves it drawn.
  const after = await $.ui.mount(BAND);
  expect(await rowLine(after)).toBeDefined();
  // A key pressed on it still posts its choice for this session and toasts the daemon's receipt;
  // how the daemon records it beside the dashboard's choice is the daemon's own (plan 4.2).
  await choose(after, clock, "later");
  expect(seen.choices).toEqual([{ sessionId: "s1", choice: "later" }]);
  expect(seen.toasts).toContain(RECEIPTS.later);
  expect(await rowLine(after)).toBeUndefined();
  await after.unmount();
  await ui.unmount();
});

test("a later registration without the block leaves the drawn row to the first prompt, which still ends it", async ($, on) => {
  const { clock, seen, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  daemon.registration = REGISTRATION;
  const before = seen.registrations.length;
  await dispatchInbox($);
  await clock.settle();
  expect(seen.registrations.length).toBeGreaterThan(before);
  expect(await rowLine(ui)).toBeDefined();
  await $.prompt.submit({ text: "hello", origin: { kind: "composer" } });
  await clock.settle();
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

// A conversation swap reaches the mod's `session.load` hook from `$.session.load`. The kit refuses
// any `{ id }` that `next()` did not answer, even from the test's own hook, so a swap that binds a
// new session cannot run here: `npm run test:modv2:paint` drives that one with a real `/clear` in
// Claude Code. A swap the core refuses answers `{ skip }`, which the test's hook can give, so the
// hook's own condition is checked here: a refused swap must leave the row as it was.

test("a vetoed conversation swap keeps the conversation, and the row with it: a key pressed on it still posts for this session and toasts", async ($, on) => {
  const { clock, seen } = world(on);
  const swaps: unknown[] = [];
  on("session.load", (_, e) => {
    swaps.push(e);
    return { skip: "on hold" };
  });
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  expect(await rowLine(ui)).toBeDefined();
  expect(await $.session.load({ messages: [] })).toEqual({ skip: "on hold" });
  await clock.settle();
  expect(swaps.length).toBe(1);
  expect(await rowLine(ui)).toBeDefined();
  await choose(ui, clock, "later");
  expect(seen.choices).toEqual([{ sessionId: "s1", choice: "later" }]);
  expect(seen.toasts).toContain(RECEIPTS.later);
  expect(await rowLine(ui)).toBeUndefined();
  await ui.unmount();
});

/** The tree as drawn, without the row: the banner and every band above it. */
const keyOf = (node) => node?.props?.key ?? node?.key;
const childrenOf = (node) => node?.children ?? node?.props?.children ?? [];
/**
 * The shape, without what the host adds: a press handle, new for every drawing, and the `part` it
 * marks a lone top-level tree with, which a tree inside the column does not carry.
 */
const plain = (tree) => JSON.parse(JSON.stringify(tree, (name, value) => (name === "handle" ? "<handle>" : name === "part" ? undefined : value)));
async function aboveTheRow(ui) {
  const drawn = await ui.drawn();
  // Two or more trees come in one column keyed `mission-control`; a lone tree is returned as it is.
  const children = keyOf(drawn) === "mission-control" ? childrenOf(drawn) : [drawn];
  return plain(children.filter((child) => keyOf(child) !== "repo-setup"));
}

test("the banner and the bands draw the same with the row as without it: the row is only added under them", async ($, on) => {
  const { clock, daemon } = world(on);
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  const drawn = await ui.drawn();
  expect(keyOf(drawn)).toBe("mission-control");
  expect(keyOf(childrenOf(drawn).at(-1))).toBe("repo-setup");
  const withRow = await aboveTheRow(ui);
  // The same drawing a moment later with the row gone (a refusal answered), on the same clock.
  daemon.choice = () => ({ status: 409, body: { error: "set up", kind: "set-up", receipt: `${REPO} is already set up for agents.` } });
  await ui.press({ key: "repo-setup:start" });
  expect(await ui.find({ key: "repo-setup" })).toBeUndefined();
  expect(await aboveTheRow(ui)).toEqual(withRow);
  await ui.unmount();
});
