// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// The launcher as the engine runs it: the first menu in the band on a fresh start, its rows pressed
// by key, the arrows and Enter on the empty prompt, the task chip taking the prompt as the
// description, and Claude's `start_dispatch` call confirmed on the same chip. The state machine and
// the trees are covered by `test/modv2-launcher-*.test.ts`.
//
// The kit's `$` cannot raise `ui.key` (its `ui` noun carries render, scroll, focus, tip and offer),
// so Enter taken at the prompt key, before any submission, is covered by `decideKey` and `step` in
// `test/modv2-launcher-model.test.ts`. Here the chip is filed through `prompt.submit`, the path a
// collapsed paste takes, and the same filing, progress and receipt follow either way.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const DAEMON = "http://127.0.0.1:7317";
const REGISTRATION = {
  sessionId: "s1",
  repoRoot: "/work/mission-control",
  created: true,
  offerLauncher: true,
  launcherMenu: true,
  counts: { running: 0, waiting: 0 },
  daemonVersion: "0.0.0",
  minModApi: 1,
  dashboardUrl: DAEMON,
};
const NO_STATES = { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 };
const INBOX = {
  items: [],
  needsYou: [],
  counts: { ...NO_STATES, waiting: 2, running: 4 },
  kindCounts: { ship: NO_STATES, scout: NO_STATES, plan: NO_STATES, bugfix: NO_STATES, document: NO_STATES, resident: NO_STATES, pipeline: NO_STATES, chat: NO_STATES },
  slots: { used: 4, ceiling: 20 },
  dashboardOnly: 0,
  foreman: { enabled: true, running: true },
};
const DRAFT = {
  draftId: "d1", repoRoot: "/work/mission-control", kind: "bugfix", kindLabel: "bugfix", afterWork: "Bug Fix Review",
  afterWorkApplies: true, words: "", context: null, needs: [], brief: "", text: "",
};
const OPTIONS = {
  questions: [{ id: "after-work", header: "After work", question: "What runs after the work?", options: [{ value: "wf-bug", label: "Bug Fix Review", description: "Default for bugfix" }, { value: "none", label: "None" }] }],
};

const BAND = { plugin: "mission-controller", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 24, bodyColumns: 100, scroll: { offset: 0, bodyRows: 24 }, view: {} } } as const;

/** A daemon answer the test lets go of: `reached` once the mod asks, the answer once `release` is called. */
function gate() {
  let reach: () => void = () => undefined;
  let release: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { reached, released, reach, release };
}
type Gate = ReturnType<typeof gate>;

/**
 * The engine beneath the mod; `posts` records every POST body by path, `toasts` every toast, `logs`
 * every transcript line. `holds` keeps the daemon's answer to a path until the test releases it.
 */
function world(on: On, registration = REGISTRATION, prompt = { text: "" }, turns = 0, holds: Record<string, Gate> = {}, confirm: unknown = { choice: "start", taskId: "t1", started: true }, launch: { status: number; body: unknown }[] = []) {
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  const seen = { posts: [] as { path: string; body: unknown }[], toasts: [] as string[], tools: [] as string[], opened: [] as string[], commands: [] as string[], fills: [] as string[], logs: [] as string[] };
  on("ui.log", (_, e) => {
    if (e.to !== "debug") seen.logs.push(e.text);
    return { value: undefined };
  });
  on("command.register", (_, e) => {
    seen.commands.push(e.name);
    return { value: { command: e.name } };
  });
  on("prompt.fill", (_, e) => {
    seen.fills.push(e.text);
    prompt.text = e.text;
    return { isFilled: true };
  });
  on("tool.register", (_, e) => {
    seen.tools.push(e.name);
    return { value: { tool: `mcp__mission-controller__${e.name}` } };
  });
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: turns }));
  on("ui.panes", () => ({ value: [] }));
  on("ui.open", (_, e) => {
    seen.opened.push(e.id);
    return { value: { isPlaced: true } };
  });
  on("ui.toast", (_, e) => {
    seen.toasts.push(e.text);
    return { value: undefined };
  });
  on("prompt.read", () => ({ value: { text: prompt.text, cursor: prompt.text.length } }));
  on("http.fetch", async (_, e) => {
    const path = e.url.slice(DAEMON.length);
    if (e.init?.body) seen.posts.push({ path, body: JSON.parse(e.init.body) });
    const held = holds[path];
    if (held) {
      held.reach();
      await held.released;
    }
    // The started task's launch context, answered in order, the last one repeated.
    if (path.startsWith("/dispatch/tasks/t1/launch-context") && launch.length > 0) {
      const reply = launch.length > 1 ? launch.shift() : launch[0];
      return { value: { status: reply.status, ok: reply.status === 200, headers: {}, text: JSON.stringify(reply.body) } };
    }
    const refused = confirm === "refused" && path === "/dispatch/drafts/d1/confirm";
    if (refused) return { value: { status: 400, ok: false, headers: {}, text: JSON.stringify({ error: "unknown repository nope" }) } };
    const body = path.startsWith("/dispatch/sessions") ? registration
      : path.startsWith("/dispatch/inbox") ? INBOX
      : path.startsWith("/dispatch/dispatch-options") ? OPTIONS
      : path === "/dispatch/drafts/d1/confirm" ? confirm
      : path === "/dispatch/drafts" ? DRAFT
      : { residents: [] };
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } };
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  return { clock, seen, prompt };
}

test("a fresh start draws the one menu: every task, then Just chat under a rule", async ($, on) => {
  const { clock } = world(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeDefined();
  for (const label of ["Ship a change", "Fix a bug", "Make a plan", "Scout it out", "Update the docs", "Just chat"]) {
    expect(await ui.find({ type: "Text", text: new RegExp(label) }), label).toBeDefined();
  }
  expect(await ui.find({ type: "Text", text: /Reviewed fix, then a PR · bugfix/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /^─+$/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Check in/ })).toBeUndefined();
  expect(await ui.find({ key: "launcher:check-in" })).toBeUndefined();
  await ui.unmount();
});

test("Just chat, the last row, puts the menu away and leaves the session as it is", async ($, on) => {
  const { clock, seen } = world(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:chat" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();
  expect(seen.opened).toEqual([]);
  expect(seen.posts.some((post) => post.path === "/dispatch/drafts")).toBe(false);
  await ui.unmount();
});

test("no menu when the daemon does not offer it", async ($, on) => {
  const quiet = world(on, { ...REGISTRATION, offerLauncher: false });
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await quiet.clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();
  await ui.unmount();
});

/** A filing's receipts among the lines and toasts, leaving out the mod's version notice. */
const receipts = (lines: string[]) => lines.filter((line) => /^(Started|Saved)/.test(line));

/** The person's description sent from the prompt, as the engine submits it. */
async function send($, prompt: { text: string }, text: string) {
  prompt.text = text;
  return $.prompt.submit({ text });
}

test("a task row opens its chip, and the prompt becomes its description and files it", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Fix a bug · mission-control · then Bug Fix Review/ })).toBeDefined();
  // Picked from the menu, the chip's Esc is Back to it.
  expect(await ui.find({ type: "Text", text: /Describe the bug below · ⏎ start now · ⇥ details · esc back/ })).toBeDefined();

  const submitted = await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  // Reached through the submission, the prompt does not enter; the line says what became of it.
  expect(submitted.drop).toBe("taken as the Mission Control task's description.");
  const draft = seen.posts.find((post) => post.path === "/dispatch/drafts");
  expect(draft?.body).toMatchObject({ kind: "bugfix", words: "the retry test flakes on CI", intent: "now" });
  expect(seen.posts.find((post) => post.path === "/dispatch/drafts/d1/confirm")?.body).toMatchObject({ choice: "start" });
  expect(seen.toasts).toContain("Started: Fix a bug in mission-control.");
  expect(seen.logs).toContain("Started: Fix a bug in mission-control.");
  expect(await ui.find({ type: "Text", text: /Fix a bug · mission-control/ })).toBeUndefined();
  await ui.unmount();
});

test("a filing empties the prompt at once and shows each step until the daemon has the task", async ($, on) => {
  const holds = { "/dispatch/drafts": gate(), "/dispatch/drafts/d1/confirm": gate() };
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" }, 0, holds);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();

  await send($, prompt, "the retry test flakes on CI");
  await holds["/dispatch/drafts"].reached;
  // The daemon has not answered, and the box is already empty: the chip shows what was sent.
  expect(prompt.text).toBe("");
  expect(await ui.find({ type: "Text", text: /"the retry test flakes on CI"/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Sending to Mission Control…/ })).toBeDefined();
  expect(await ui.find({ key: "chip:working" })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /⏎/ })).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /dropped/ })).toBeUndefined();

  holds["/dispatch/drafts"].release();
  await holds["/dispatch/drafts/d1/confirm"].reached;
  expect(await ui.find({ type: "Text", text: /Starting Fix a bug in mission-control…/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Sending to Mission Control…/ })).toBeUndefined();
  expect(receipts(seen.toasts)).toEqual([]);
  expect(receipts(seen.logs)).toEqual([]);

  holds["/dispatch/drafts/d1/confirm"].release();
  await clock.settle();
  expect(receipts(seen.logs)).toEqual(["Started: Fix a bug in mission-control."]);
  expect(seen.toasts).toContain("Started: Fix a bug in mission-control.");
  expect(await ui.find({ key: "chip:progress" })).toBeUndefined();
  expect(prompt.text).toBe("");
  await ui.unmount();
});

test("a refusal ends the progress with the daemon's sentence and puts the description back", async ($, on) => {
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" }, 0, {}, "refused");
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /unknown repository nope/ })).toBeDefined();
  expect(await ui.find({ key: "chip:progress" })).toBeUndefined();
  expect(prompt.text).toBe("the retry test flakes on CI");
  expect(receipts(seen.logs)).toEqual([]);
  expect(receipts(seen.toasts)).toEqual([]);
  await ui.unmount();
});

test("Claude's first start_dispatch call answers at once with a summary and files nothing", async ($, on) => {
  const { clock, seen } = world(on, { ...REGISTRATION, offerLauncher: false });
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(seen.tools).toEqual(["start_dispatch"]);

  // The kit's host has no permission stage after tool.call, so the run is raised as the engine would.
  // The first call answers at once with the summary Claude tells the person: it never waits on
  // them, because the engine ends a tool.run hook held past its budget (the bug this pins).
  const proposed = await $.tool.run({ tool: TOOL, brief: "the retry test flakes", title: "Fix flaky retry test", kind: "bugfix", context: "poller.ts line 40" });
  const summary = resultText(proposed);
  expect(summary).toMatch(/^Not created yet\./);
  expect(summary).toContain("Kind: Fix a bug (bugfix)");
  expect(summary).toContain("Repo: mission-control");
  expect(summary).toContain("After work: Bug Fix Review (the default for bugfix); other choices: None");
  expect(summary).toContain("When: start now");
  expect(summary).toContain('confirm: "mc-1"');
  expect(seen.posts.some((post) => post.path === "/dispatch/drafts")).toBe(false);
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /Fix a bug · mission-control/ })).toBeUndefined();
  await ui.unmount();
});

const TOOL = "mcp__mission-controller__start_dispatch";
/** The engine beneath the mod enters a prompt the mod lets through: the person's reply to Claude. */
const promptEnters = (on: On) => on("prompt.submit", (_, e) => ({ text: e.text }));
/** The text a tool run answered with, however the kit wraps it. */
const resultText = (answer: unknown): string => {
  const result = (answer as { result?: unknown })?.result ?? answer;
  return typeof result === "string" ? result : JSON.stringify(result);
};

test("a confirm files only after the person replied, inside the call, and answers with the receipt", async ($, on) => {
  const holds = { "/dispatch/drafts/d1/confirm": gate() };
  const { clock, seen } = world(on, REGISTRATION, { text: "" }, 0, holds);
  promptEnters(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.tool.run({ tool: TOOL, brief: "the retry test flakes", title: "Fix flaky retry test", kind: "bugfix", context: "poller.ts line 40" });

  // Claude cannot approve its own proposal in the same turn.
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mc-1" }))).toMatch(/has not replied/);
  expect(seen.posts.some((post) => post.path === "/dispatch/drafts")).toBe(false);

  await $.prompt.submit({ text: "yes, go ahead", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mc-0" }))).toMatch(/not the latest proposal/);

  const confirmed = $.tool.run({ tool: TOOL, confirm: "mc-1" });
  await holds["/dispatch/drafts/d1/confirm"].reached;
  // While the daemon confirms, the chip shows the filing; there is nothing to press.
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /Fix flaky retry test/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Starting "Fix flaky retry test"…/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /⏎/ })).toBeUndefined();
  holds["/dispatch/drafts/d1/confirm"].release();

  expect(resultText(await confirmed)).toBe('Started "Fix flaky retry test": Fix a bug in mission-control.');
  await clock.settle();
  expect(seen.posts.find((post) => post.path === "/dispatch/drafts")?.body).toMatchObject({ kind: "bugfix", words: "the retry test flakes", context: "poller.ts line 40", intent: "now" });
  expect(seen.posts.find((post) => post.path === "/dispatch/drafts/d1/confirm")?.body).toMatchObject({ choice: "start" });
  expect(seen.toasts).toContain('Started "Fix flaky retry test": Fix a bug in mission-control.');
  expect(await ui.find({ key: "chip:progress" })).toBeUndefined();
  // A confirm files once: the code is spent.
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mc-1" }))).toMatch(/not the latest proposal/);
  await ui.unmount();
});

test("a person's change is a fresh proposal: After work named by them is the one filed", async ($, on) => {
  const { clock, seen } = world(on);
  promptEnters(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.tool.run({ tool: TOOL, brief: "the retry test flakes", kind: "bugfix" });
  await $.prompt.submit({ text: "no review this time", origin: { kind: "composer" } });
  const changed = resultText(await $.tool.run({ tool: TOOL, brief: "the retry test flakes", kind: "bugfix", afterWork: "None" }));
  expect(changed).toContain("After work: None; other choices: Bug Fix Review");
  expect(changed).toContain('confirm: "mc-2"');
  // The reply came before this proposal, so it does not approve it.
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mc-2" }))).toMatch(/has not replied/);
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await $.tool.run({ tool: TOOL, confirm: "mc-2" });
  await clock.settle();
  expect(seen.posts.find((post) => post.path === "/dispatch/drafts")?.body).toMatchObject({ kind: "bugfix", workflowId: "none" });
});

test("without the flag the daemon answers launcherMenu false and Claude gets no tool", async ($, on) => {
  const { clock, seen } = world(on, { ...REGISTRATION, offerLauncher: false, launcherMenu: false });
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(seen.tools).toEqual([]);
});

const DISPATCH = (args: string) => ({ command: "mission-dispatch", args, origin: { kind: "composer" }, presentation: { isFullscreen: false, columns: 100 } });
/** A session already under way: a resume, so the first menu never shows by itself. */
const MID_SESSION = 3;

test("/mission-dispatch opens the menu mid-session, where the first menu never shows", async ($, on) => {
  const { clock, seen } = world(on, REGISTRATION, { text: "" }, MID_SESSION);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(seen.commands).toContain("mission-dispatch");
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();

  const answer = await $.command.run(DISPATCH(""));
  await clock.settle();
  expect(answer.text).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Fix a bug/ })).toBeDefined();
  // The command asked the daemon first, so the flag it read is the one on now.
  expect(seen.posts.some((post) => post.path === "/dispatch/sessions")).toBe(true);

  await ui.press({ key: "launcher:kind:scout" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Scout it out · mission-control/ })).toBeDefined();
  await ui.unmount();
});

test("/mission-dispatch with a kind and words opens that chip with the words in the prompt, and Enter files them", async ($, on) => {
  const { clock, seen } = world(on, REGISTRATION, { text: "" }, MID_SESSION);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run(DISPATCH("bugfix the retry test flakes on CI"));
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /Fix a bug · mission-control · then Bug Fix Review/ })).toBeDefined();
  expect(seen.fills).toContain("the retry test flakes on CI");

  await $.prompt.submit({ text: "the retry test flakes on CI" });
  await clock.settle();
  expect(seen.posts.find((post) => post.path === "/dispatch/drafts")?.body).toMatchObject({ kind: "bugfix", words: "the retry test flakes on CI" });
  expect(seen.toasts).toContain("Started: Fix a bug in mission-control.");
  await ui.unmount();
});

test("/mission-dispatch with the flag off says so and draws nothing", async ($, on) => {
  const { clock, seen } = world(on, { ...REGISTRATION, offerLauncher: false, launcherMenu: false }, { text: "" }, MID_SESSION);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const answer = await $.command.run(DISPATCH("ship tidy the logging"));
  await clock.settle();
  expect(answer.text).toMatch(/launcher is a preview that is turned off/);
  expect(answer.text).toMatch(/Settings > Feature flags/);
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /Ship a change · / })).toBeUndefined();
  expect(seen.fills).toEqual([]);
  expect(seen.tools).toEqual([]);
  expect(seen.posts.some((post) => post.path === "/dispatch/drafts")).toBe(false);
  await ui.unmount();
});

test("/mission-dispatch over an open chip leaves it and says how to finish it", async ($, on) => {
  const { clock } = world(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:plan" });
  await clock.settle();
  const answer = await $.command.run(DISPATCH("ship something else"));
  expect(answer.text).toMatch(/already open above the prompt/);
  expect(await ui.find({ type: "Text", text: /Make a plan · mission-control/ })).toBeDefined();
  await ui.unmount();
});

/** What the worker of t1 was given: a skill skipped for its size, the standing instructions and the contract sent. */
const LAUNCH = {
  sessionId: "w1",
  bytes: 120,
  sections: [
    { id: "instructions", label: "Standing instructions", token: "standing instructions", state: "sent", detail: "3 entries", bytes: 60, text: "Run the linter first.", format: "markdown", note: null },
    { id: "skill", label: "Task skill", token: "bugfix skill", state: "skipped", detail: "over the size limit", bytes: null, text: null, format: "markdown", note: "Too large to send." },
    { id: "contract", label: "Contract", token: "contract", state: "sent", detail: "bugfix", bytes: 60, text: "Reproduce, then fix.", format: "markdown", note: null },
  ],
};
const NO_SESSION_YET = { status: 409, body: { error: "no live session for t1" } };
const summaries = (lines: string[]) => lines.filter((line) => line.startsWith("Added by Mission Control"));

test("a chip's started task gets one line under its receipt once the worker has its first turn", async ($, on) => {
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" }, 0, {}, undefined, [NO_SESSION_YET, { status: 200, body: LAUNCH }]);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(seen.logs).toContain("Started: Fix a bug in mission-control.");
  // The worker has no first turn yet: nothing is said until it has.
  expect(summaries(seen.logs)).toEqual([]);
  await clock.advance(2_000);
  await clock.settle();
  expect(summaries(seen.logs)).toEqual([
    "Added by Mission Control: ! bugfix skill, standing instructions, contract (/mission-control-inbox, then the task, to read it in the pane)",
  ]);
  // The line follows the receipt, and is said once.
  expect(seen.logs.indexOf(summaries(seen.logs)[0])).toBeGreaterThan(seen.logs.indexOf("Started: Fix a bug in mission-control."));
  await clock.advance(10_000);
  await clock.settle();
  expect(summaries(seen.logs)).toHaveLength(1);
  await ui.unmount();
});

test("a chip's task saved to the backlog, or slow to start, gets no line", async ($, on) => {
  const saved = world(on, REGISTRATION, { text: "" }, 0, {}, { choice: "backlog", taskId: "t1", started: false }, [{ status: 200, body: LAUNCH }]);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await saved.clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await saved.clock.settle();
  await send($, saved.prompt, "later: the retry test flakes");
  await saved.clock.settle();
  await saved.clock.advance(40_000);
  await saved.clock.settle();
  expect(summaries(saved.seen.logs)).toEqual([]);
  expect(saved.seen.posts.some((post) => post.path.includes("launch-context"))).toBe(false);
  await ui.unmount();
});

test("a slow start is given up after the wait, without a line", async ($, on) => {
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" }, 0, {}, undefined, [NO_SESSION_YET]);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  for (let i = 0; i < 20; i++) {
    await clock.advance(2_000);
    await clock.settle();
  }
  expect(summaries(seen.logs)).toEqual([]);
  await ui.unmount();
});

const TOOL_ROW = (expanded: boolean) => ({
  plugin: "mission-controller",
  surface: "terminal",
  component: "ToolResult",
  props: { tool_use_id: "tu-confirm", tool: TOOL, output: 'Started "Fix flaky retry test": Fix a bug in mission-control.', isErrored: false, isExpanded: expanded },
}) as const;

test("Claude's confirmed call shows the summary on its row, and ctrl+o shows every section", async ($, on) => {
  const { clock } = world(on, REGISTRATION, { text: "" }, 0, {}, undefined, [{ status: 200, body: LAUNCH }]);
  promptEnters(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.tool.run({ tool: TOOL, brief: "the retry test flakes", title: "Fix flaky retry test", kind: "bugfix" });
  await $.prompt.submit({ text: "yes, go ahead", origin: { kind: "composer" } });
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mc-1", tool_use_id: "tu-confirm" }))).toBe('Started "Fix flaky retry test": Fix a bug in mission-control.');
  await clock.settle();

  const row = await $.ui.mount(TOOL_ROW(false));
  expect(await row.find({ type: "Text", text: /Added by Mission Control/ })).toBeDefined();
  expect(await row.find({ type: "Text", text: /! bugfix skill/ })).toBeDefined();
  expect(await row.find({ type: "Text", text: /Run the linter first/ })).toBeUndefined();
  await row.unmount();

  const full = await $.ui.mount(TOOL_ROW(true));
  expect(await full.find({ type: "Text", text: /Run the linter first\./ })).toBeDefined();
  expect(await full.find({ type: "Text", text: /Too large to send\./ })).toBeDefined();
  expect(await full.find({ type: "Text", text: /Reproduce, then fix\./ })).toBeDefined();
  await full.unmount();

  // Another tool's row, or a call that started nothing, is drawn as the engine draws it.
  const other = await $.ui.mount({ ...TOOL_ROW(false), props: { ...TOOL_ROW(false).props, tool_use_id: "tu-proposal" } });
  expect(await other.find({ type: "Text", text: /Added by Mission Control/ })).toBeUndefined();
  await other.unmount();
});
