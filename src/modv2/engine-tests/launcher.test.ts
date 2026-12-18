// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// The launcher as the engine runs it: the first menu in the band on a fresh start, its rows pressed,
// the step launcher that a kind opens (After work, Model and Effort, Repo, then the Prompt) filing
// through `POST /dispatch/run`. The
// state machine and the trees are covered by `test/modv2-launcher-*.test.ts`.
//
// The kit's `$` cannot raise `ui.key`, so the keys that walk the steps are covered by `decideKey` and
// `step` in `test/modv2-launcher-steps.test.ts`. Here a daemon that offers one choice at every step
// (`solo()`) opens the launcher on the Prompt, which is filed through `prompt.submit`, the path a
// collapsed paste takes; the same filing, progress and receipt follow either way.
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
/**
 * What the step launcher's routes answer. `CHOICES` and `REPOS` leave a choice at every step; `solo()` leaves
 * one at each, so the launcher skips to the Prompt. `run` is the answer to `POST /dispatch/run`.
 */
const MODEL = { id: "opus-5-5", label: "Opus 5.5", efforts: ["low", "high"], defaultEffort: "high" };
const CHOICES = {
  kind: "bugfix", kindLabel: "Fix a bug", afterWorkApplies: true, liveEnabled: true,
  afterWork: [{ value: "wf-bug", label: "Bug Fix Review", default: true, needsLive: false }, { value: null, label: "None", default: false, needsLive: false }],
  agents: [{ value: "claude", label: "Claude Code", defaultModel: "opus-5-5", defaultEfforts: [], defaultEffort: null, models: [MODEL, { ...MODEL, id: "sonnet-5-5", label: "Sonnet 5.5" }] }],
};
const REPO = { name: "mission-control", path: "/work/mission-control", trusted: true, refusal: null };
const REPOS = { current: REPO, nearby: [{ ...REPO, name: "api", path: "/work/api" }], truncated: false };
const RUN_OK = { preview: false, plan: {}, task: { id: "t1", title: "Fix flaky retry test" } };
const TRUST_OK = { liveEnabled: true, repoTrusted: true, repoChanged: true, liveChanged: false };
const RUNNING = { outcome: "running", taskStatus: "running", task: { id: "t1", title: "Fix flaky retry test", callSign: "Nova" } };
const answers = { choices: CHOICES as unknown, repos: REPOS as unknown, run: { status: 200, body: RUN_OK as unknown }, trust: { status: 200, body: TRUST_OK as unknown }, status: { status: 200, body: RUNNING as unknown } };
const solo = () => {
  answers.choices = { ...CHOICES, afterWork: [CHOICES.afterWork[0]], agents: [{ ...CHOICES.agents[0], models: [{ ...MODEL, efforts: ["high"] }] }] };
  answers.repos = { ...REPOS, nearby: [] };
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
/** When set, the daemon answers every session registration with this refusal (Headless mode off answers 404). */
const registrationRefusal: { current: { status: number; body: unknown } | null } = { current: null };
/** What the daemon answers to `GET /dispatch/workers/{id}/launch-context`, and the paths it was asked for. */
const workerRead: { current: { status: number; body: unknown } | null; paths: string[] } = { current: null, paths: [] };
/** The person's keybindings file, as the mod reads it for the chip's chord hint. */
const KEYBINDINGS = JSON.stringify({ bindings: [{ context: "Chat", bindings: { "ctrl+x a": "command:mission-key-agent", "ctrl+x m": "command:mission-key-model", "ctrl+x w": "command:mission-key-after-work" } }] });

/**
 * The engine beneath the mod; `posts` records every POST body by path, `toasts` every toast, `logs`
 * every transcript line. `holds` keeps the daemon's answer to a path until the test releases it.
 */
function world(on: On, registration = REGISTRATION, prompt = { text: "" }, turns = 0, holds: Record<string, Gate> = {}) {
  Object.assign(answers, { choices: CHOICES, repos: REPOS, run: { status: 200, body: RUN_OK }, trust: { status: 200, body: TRUST_OK }, status: { status: 200, body: RUNNING } });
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
    if (path === "/dispatch/launcher/choices" || path === "/dispatch/launcher/repos") {
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(path.endsWith("choices") ? answers.choices : answers.repos) } };
    }
    if (path === "/dispatch/launcher/trust") return { value: { status: answers.trust.status, ok: answers.trust.status === 200, headers: {}, text: JSON.stringify(answers.trust.body) } };
    if (path.startsWith("/dispatch/runs/")) return { value: { status: answers.status.status, ok: answers.status.status === 200, headers: {}, text: JSON.stringify(answers.status.body) } };
    if (path === "/dispatch/run") return { value: { status: answers.run.status, ok: answers.run.status === 200, headers: {}, text: JSON.stringify(answers.run.body) } };
    if (registrationRefusal.current && path.startsWith("/dispatch/sessions")) {
      return { value: { status: registrationRefusal.current.status, ok: false, headers: {}, text: JSON.stringify(registrationRefusal.current.body) } };
    }
    if (path.startsWith("/dispatch/workers/")) {
      workerRead.paths.push(path);
      const answer = workerRead.current ?? { status: 404, body: { error: "no worker", code: "unknown_session" } };
      return { value: { status: answer.status, ok: answer.status === 200, headers: {}, text: JSON.stringify(answer.body) } };
    }
    const body = path.startsWith("/dispatch/sessions") ? registration
      : path.startsWith("/dispatch/inbox") ? INBOX
      : { residents: [] };
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } };
  });
  on("fs.read", (_, e) => (e.path === "/home/test/.claude/keybindings.json" ? { value: KEYBINDINGS } : undefined));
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
  return $.prompt.submit({ text, origin: { kind: "composer" } });
}

test("a task row opens the step launcher on After work: the default first and marked, and pressing a row chooses it", async ($, on) => {
  const { clock } = world(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Fix a bug · Bug Fix Review · Opus 5\.5 \(high\) · mission-control/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /^  After work$/ })).toBeDefined();
  expect(await ui.find({ key: "step:afterWork:0" })).toBeDefined();
  expect(await ui.find({ key: "step:afterWork:1" })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /↑↓ choose · ⏎ next · ⇥ prompt · esc back/ })).toBeDefined();
  await ui.press({ key: "step:afterWork:1" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Fix a bug · None · Opus 5\.5 \(high\) · mission-control/ })).toBeDefined();
  await ui.unmount();
});

test("with one choice at every step the launcher opens on the Prompt, and the prompt files the task through the run route", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Fix a bug · Bug Fix Review · Opus 5\.5 \(high\) · mission-control/ })).toBeDefined();
  // The hint names the start key and the backlog key.
  expect(await ui.find({ type: "Text", text: /Describe the bug below · ⏎ start now · ctrl\+q save to backlog · esc back/ })).toBeDefined();

  const submitted = await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  // Reached through the submission, the prompt does not enter; the line says what became of it.
  expect(submitted.drop).toBe("taken as the Mission Control task's description.");
  const run = seen.posts.find((post) => post.path === "/dispatch/run");
  expect(run?.body).toEqual({
    prompt: "the retry test flakes on CI", repo: "/work/mission-control", kind: "bugfix", workflowId: "wf-bug",
    agent: "claude", model: "opus-5-5", effort: "high", sessionId: "s1",
  });
  expect(seen.posts.some((post) => post.path.startsWith("/dispatch/drafts"))).toBe(false);
  expect(seen.toasts).toContain("Started: Fix flaky retry test");
  expect(seen.logs).toContain("Started: Fix flaky retry test");
  expect(await ui.find({ type: "Text", text: /Describe the bug below/ })).toBeUndefined();
  await ui.unmount();
});

test("a collapsed paste is filed in full and the box that held it is emptied", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();

  // The box shows the collapsed block; the submission carries the whole text.
  prompt.text = "[Pasted text #1 +40 lines]";
  await $.prompt.submit({ text: "the whole pasted brief, all forty lines", origin: { kind: "composer" } });
  await clock.settle();
  expect(seen.posts.find((post) => post.path === "/dispatch/run")?.body).toMatchObject({ prompt: "the whole pasted brief, all forty lines" });
  expect(prompt.text).toBe("");
  await ui.unmount();
});

test("a filing empties the prompt at once and shows one progress line until the daemon has the task", async ($, on) => {
  const holds = { "/dispatch/run": gate() };
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" }, 0, holds);
  solo();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();

  await send($, prompt, "the retry test flakes on CI");
  await holds["/dispatch/run"].reached;
  // The daemon has not answered, and the box is already empty: one line says what is under way.
  expect(prompt.text).toBe("");
  expect(await ui.find({ type: "Text", text: /Starting Fix a bug in mission-control…/ })).toBeDefined();
  expect(await ui.find({ key: "launcher:working" })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /⏎/ })).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /dropped/ })).toBeUndefined();
  expect(receipts(seen.toasts)).toEqual([]);
  expect(receipts(seen.logs)).toEqual([]);

  holds["/dispatch/run"].release();
  await clock.settle();
  expect(receipts(seen.logs)).toEqual(["Started: Fix flaky retry test"]);
  expect(seen.toasts).toContain("Started: Fix flaky retry test");
  expect(await ui.find({ key: "launcher:progress" })).toBeUndefined();
  expect(prompt.text).toBe("");
  await ui.unmount();
});

// The ctrl+q key that asks for the backlog is covered by `decideKey` and `runRequest` (`shelve: true`) in the
// unit tests; the kit cannot raise it. Here the daemon says it shelved the run, and the receipt reads so.
test("a run the daemon shelved gets the backlog receipt",async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  answers.run = { status: 200, body: { ...RUN_OK, shelved: true } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "later");
  await clock.settle();
  expect(seen.toasts).toContain("Saved to the backlog: Fix flaky retry test");
  await ui.unmount();
});

test("a refusal shows the daemon's sentence on the launcher and puts the prompt text back", async ($, on) => {
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" }, 0, {});
  solo();
  const sentence = "/work/mission-control is outside your trusted folders. Add it in Settings.";
  answers.run = { status: 409, body: { error: sentence, code: "refused", fix: "Settings > Workflows" } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: new RegExp(sentence.replace(/[.]/g, "\\.")) })).toBeDefined();
  expect(await ui.find({ key: "launcher:progress" })).toBeUndefined();
  // The launcher is back on Repo, the step the refusal concerns, and the words are in the box.
  expect(await ui.find({ type: "Text", text: /^  Repo$/ })).toBeDefined();
  expect(prompt.text).toBe("the retry test flakes on CI");
  expect(seen.opened).toEqual([]);
  expect(receipts(seen.logs)).toEqual([]);
  expect(receipts(seen.toasts)).toEqual([]);
  await ui.unmount();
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
  expect(await ui.find({ type: "Text", text: /Scout it out · / })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /^  After work$/ })).toBeDefined();
  await ui.unmount();
});

test("/mission-dispatch with a kind and words opens at After work with that kind chosen, and the words are in the prompt", async ($, on) => {
  const { clock, seen } = world(on, REGISTRATION, { text: "" }, MID_SESSION);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run(DISPATCH("bugfix the retry test flakes on CI"));
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /Fix a bug · Bug Fix Review/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /^  After work$/ })).toBeDefined();
  expect(seen.fills).toContain("the retry test flakes on CI");
  await ui.unmount();
});

test("/mission-dispatch with a kind and words files them from the Prompt when nothing else is left to choose", async ($, on) => {
  const { clock, seen } = world(on, REGISTRATION, { text: "" }, MID_SESSION);
  solo();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run(DISPATCH("bugfix the retry test flakes on CI"));
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /Describe the bug below/ })).toBeDefined();
  await $.prompt.submit({ text: "the retry test flakes on CI", origin: { kind: "composer" } });
  await clock.settle();
  expect(seen.posts.find((post) => post.path === "/dispatch/run")?.body).toMatchObject({ kind: "bugfix", prompt: "the retry test flakes on CI" });
  expect(seen.toasts).toContain("Started: Fix flaky retry test");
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

test("/mission-control-dispatch opens the menu with only Headless mode on, where /mission-dispatch is refused", async ($, on) => {
  const { clock, seen } = world(on, { ...REGISTRATION, offerLauncher: false, launcherMenu: false }, { text: "" }, MID_SESSION);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(seen.commands).toContain("mission-control-dispatch");
  const refused = await $.command.run(DISPATCH(""));
  expect(refused.text).toMatch(/launcher is a preview that is turned off/);
  const answer = await $.command.run({ ...DISPATCH(""), command: "mission-control-dispatch" });
  await clock.settle();
  expect(answer.text).toBeUndefined();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeDefined();
  await ui.unmount();
});

test("the banner's launcher button opens what /mission-control-dispatch opens, and a second press closes the menu", async ($, on) => {
  const { clock, seen } = world(on, { ...REGISTRATION, offerLauncher: false, launcherMenu: false }, { text: "" }, MID_SESSION);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();
  expect((await ui.find({ key: "launcher-toggle" }))?.props).toMatchObject({ label: "l Open launcher", hotkey: "l" });
  const registrations = seen.posts.filter((post) => post.path === "/dispatch/sessions").length;

  await ui.press({ key: "launcher-toggle" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeDefined();
  // The command's path: the flag is asked for again first, and Headless mode alone opens it.
  expect(seen.posts.filter((post) => post.path === "/dispatch/sessions").length).toBeGreaterThan(registrations);
  expect((await ui.find({ key: "launcher-toggle" }))?.props.label).toBe("l Close launcher");

  await ui.press({ key: "launcher-toggle" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();
  // Neither press was refused: the only toast is the version notice every session here gets.
  expect(seen.toasts.filter((toast) => !toast.startsWith("This mod"))).toEqual([]);
  await ui.unmount();
});

test("/mission-control-dispatch with modv2-launcher off carries the launcher through filing", async ($, on) => {
  const { clock, seen } = world(on, { ...REGISTRATION, offerLauncher: false, launcherMenu: false }, { text: "" }, MID_SESSION);
  solo();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ ...DISPATCH("bugfix the retry test flakes on CI"), command: "mission-control-dispatch" });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /Fix a bug · / })).toBeDefined();
  await $.prompt.submit({ text: "the retry test flakes on CI", origin: { kind: "composer" } });
  await clock.settle();
  expect(seen.posts.find((post) => post.path === "/dispatch/run")?.body).toMatchObject({ kind: "bugfix", prompt: "the retry test flakes on CI", sessionId: "s1" });
  expect(seen.toasts).toContain("Started: Fix flaky retry test");
  await ui.unmount();
});

test("/mission-control-dispatch with Headless mode off is refused by the daemon and draws no launcher", async ($, on) => {
  const { clock, seen } = world(on, REGISTRATION, { text: "" }, MID_SESSION);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  // Headless mode is turned off after start-up: the daemon answers every /dispatch route with its disabled 404.
  registrationRefusal.current = { status: 404, body: { error: "This feature is disabled.", feature: "headless-mode" } };
  try {
    // A task kind and the inbox words alike: none reaches a handler before the live Headless check.
    for (const args of ["ship tidy the logging", "inbox", "pane"]) {
      const answer = await $.command.run({ ...DISPATCH(args), command: "mission-control-dispatch" });
      await clock.settle();
      expect(answer.exitCode).toBe(1);
      expect(answer.text).toBeDefined();
    }
    expect(seen.opened).toEqual([]);
    const ui = await $.ui.mount(BAND);
    expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();
    expect(await ui.find({ type: "Text", text: /Ship a change · / })).toBeUndefined();
    // The banner's launcher button follows the same answer: it is gone with Headless mode.
    expect(await ui.find({ key: "launcher-toggle" })).toBeUndefined();
    expect(seen.fills).toEqual([]);
    expect(seen.posts.some((post) => post.path === "/dispatch/drafts")).toBe(false);
    await ui.unmount();
  } finally {
    registrationRefusal.current = null;
  }
});

test("/mission-dispatch over an open launcher leaves it and says how to finish it", async ($, on) => {
  const { clock } = world(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:plan" });
  await clock.settle();
  const answer = await $.command.run(DISPATCH("ship something else"));
  expect(answer.text).toMatch(/already open above the prompt/);
  expect(await ui.find({ type: "Text", text: /Make a plan · / })).toBeDefined();
  await ui.unmount();
});

test("a prompt a notification delivers is never taken as the open launcher's description", async ($, on) => {
  const { clock, seen } = world(on);
  solo();
  on("prompt.submit", (_, e) => ({ text: e.text }));
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await $.prompt.submit({ text: "a build finished", origin: { kind: "task-notification" } });
  await clock.settle();
  expect(seen.posts.some((post) => post.path === "/dispatch/run")).toBe(false);
  expect(await ui.find({ type: "Text", text: /Fix a bug · / })).toBeDefined();
  await ui.unmount();
});

test("a refusal puts the description back before what the person typed while it was pending", async ($, on) => {
  const holds = { "/dispatch/run": gate() };
  const { clock, prompt } = world(on, REGISTRATION, { text: "" }, 0, holds);
  solo();
  answers.run = { status: 409, body: { error: "Mission Control is busy", code: "refused" } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await holds["/dispatch/run"].reached;
  // The box is open for typing while the daemon answers: the person starts their next message.
  prompt.text = "also check the lint job";
  holds["/dispatch/run"].release();
  await clock.settle();
  expect(prompt.text).toBe("the retry test flakes on CI\nalso check the lint job");
  expect(await ui.find({ type: "Text", text: /Mission Control is busy/ })).toBeDefined();
  await ui.unmount();
});

test("a refusal does not double a description the person already typed back", async ($, on) => {
  const holds = { "/dispatch/run": gate() };
  const { clock, prompt } = world(on, REGISTRATION, { text: "" }, 0, holds);
  solo();
  answers.run = { status: 409, body: { error: "Mission Control is busy", code: "refused" } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await holds["/dispatch/run"].reached;
  prompt.text = "the retry test flakes on CI";
  holds["/dispatch/run"].release();
  await clock.settle();
  expect(prompt.text).toBe("the retry test flakes on CI");
  await ui.unmount();
});

test("a description holding an attached image is refused: nothing is filed and the launcher stays open", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  const answer = await send($, prompt, "the layout broke, see [Image #1]");
  await clock.settle();
  expect(answer.drop).toBe("A task description is text only. Remove the attached image, then press Enter.");
  expect(seen.posts.some((post) => post.path === "/dispatch/run")).toBe(false);
  expect(await ui.find({ type: "Text", text: /Fix a bug · / })).toBeDefined();
  await ui.unmount();
});

test("turning the preview off closes the first menu", async ($, on) => {
  const registration = { ...REGISTRATION };
  const { clock } = world(on, registration);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeDefined();
  registration.launcherMenu = false;
  registration.offerLauncher = false;
  await $.command.run(DISPATCH(""));
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeUndefined();
  await ui.unmount();
});

test("filing checks the flag as it is now: turned off since the launcher opened, nothing is filed and the words come back", async ($, on) => {
  const registration = { ...REGISTRATION };
  const { clock, seen, prompt } = world(on, registration);
  solo();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  registration.launcherMenu = false;
  registration.offerLauncher = false;
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(seen.posts.some((post) => post.path === "/dispatch/run")).toBe(false);
  expect(await ui.find({ type: "Text", text: /launcher is a preview that is turned off/ })).toBeDefined();
  expect(prompt.text).toBe("the retry test flakes on CI");
  await ui.unmount();
});

test("a chord over the step launcher says where the arrow keys are and changes nothing", async ($, on) => {
  const { clock, seen } = world(on, { ...REGISTRATION, keyboardShortcuts: true });
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await $.command.run({ command: "mission-key-agent", args: "" });
  await clock.settle();
  expect(seen.toasts).toContain("Model and After work are steps of the launcher now: use the arrow keys on them.");
  expect(await ui.find({ type: "Text", text: /Fix a bug · Bug Fix Review/ })).toBeDefined();
  await ui.unmount();
});

test("a chord with no chip open says so and changes nothing", async ($, on) => {
  const { clock, seen } = world(on, { ...REGISTRATION, keyboardShortcuts: true });
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ command: "mission-key-agent", args: "" });
  await clock.settle();
  expect(seen.toasts.some((text) => /Open a task first/.test(text))).toBe(true);
});

// `/mission-control-added` prints what Mission Control added to a task Claude started. Nothing records a worker
// for a task started with `mctl run` yet, so the command's answers without one are what can be driven here;
// the section text itself is covered by `test/modv2-launch-band.test.ts`.
test("/mission-control-added with no task recorded says so and reads nothing from the daemon", async ($, on) => {
  workerRead.paths = [];
  workerRead.current = { status: 200, body: { sessionId: "worker-1", bytes: 1, sections: [] } };
  const { clock } = world(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const printed = JSON.stringify(await $.command.run({ command: "mission-control-added", args: "" }));
  expect(printed).toMatch(/No task started in this session has anything from Mission Control to show yet/);
  expect(printed).toContain("isTextDisplayOnly");
  expect(workerRead.paths.length).toBe(0);
});

test("/mission-control-added answers that Headless mode is off, and reads nothing, once the mode is off", async ($, on) => {
  workerRead.paths = [];
  const registration = { ...REGISTRATION, launcherMenu: false };
  const { clock } = world(on, registration);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const printed = JSON.stringify(await $.command.run({ command: "mission-control-added", args: "" }));
  expect(printed).toMatch(/Headless mode is off/);
  expect(workerRead.paths.length).toBe(0);
});

// ---------------------------------------------------------------- trust, Live delivery and the notices

const trustPosts = (seen) => seen.posts.filter((post) => post.path === "/dispatch/launcher/trust");
const runPosts = (seen) => seen.posts.filter((post) => post.path === "/dispatch/run");
const untrusted = () => { answers.repos = { ...answers.repos, current: { ...REPO, trusted: false } }; };
/** A Live After work that is the kind's only choice, so the launcher opens on the Prompt, with Live delivery off. */
const liveOnly = () => {
  answers.choices = { ...answers.choices, liveEnabled: false, afterWork: [{ value: "wf-live", label: "Live Review", default: true, needsLive: true }] };
};

test("a trusted repository is filed with no trust line and no trust call, then the running notice follows", async ($, on) => {
  const holds = { "/dispatch/run": gate() };
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" }, 0, holds);
  solo();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await holds["/dispatch/run"].reached;
  expect(await ui.find({ type: "Text", text: /Starting Fix a bug in mission-control…/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Trusted .* for workflows/ })).toBeUndefined();
  holds["/dispatch/run"].release();
  await clock.settle();
  expect(trustPosts(seen)).toEqual([]);
  expect(seen.toasts).toContain("Started: Fix flaky retry test");
  expect(await ui.find({ type: "Text", text: /Nova is running · Fix a bug · mission-control/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /\bt1\b/ })).toBeUndefined();
  // One Dismiss button holds the line: a click on it and Enter under the focus are the same press.
  await ui.press({ key: "launcher:notice:dismiss" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Nova is running/ })).toBeUndefined();
  await ui.unmount();
});

test("an untrusted repository is trusted for that repository only, the progress line says so, and Live delivery is left alone", async ($, on) => {
  const holds = { "/dispatch/launcher/trust": gate(), "/dispatch/run": gate() };
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" }, 0, holds);
  solo();
  untrusted();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await holds["/dispatch/launcher/trust"].reached;
  expect(await ui.find({ type: "Text", text: /Checking trust…/ })).toBeDefined();
  holds["/dispatch/launcher/trust"].release();
  await clock.advance(10);
  expect(await ui.find({ type: "Text", text: /Trusted mission-control for workflows/ })).toBeDefined();
  await clock.advance(1_000);
  await holds["/dispatch/run"].reached;
  expect(await ui.find({ type: "Text", text: /Starting Fix a bug in mission-control…/ })).toBeDefined();
  holds["/dispatch/run"].release();
  await clock.settle();
  expect(trustPosts(seen)).toEqual([{ path: "/dispatch/launcher/trust", body: { sessionId: "s1", op: "grant-repo", repo: "/work/mission-control" } }]);
  expect(runPosts(seen)).toHaveLength(1);
  expect(seen.toasts).toContain("Started: Fix flaky retry test");
  await ui.unmount();
});

test("a guarded folder shows the guard's reason, files nothing and puts the words back", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  untrusted();
  const reason = "/work/mission-control is too broad to trust. Pick a repository inside it.";
  answers.trust = { status: 409, body: { error: reason, code: "guarded" } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.advance(1_000);
  expect(await ui.find({ type: "Text", text: new RegExp(reason.replace(/[.]/g, "\\.")) })).toBeDefined();
  // Back on Repo, not on the Prompt: the reason is about the repository.
  expect(await ui.find({ type: "Text", text: /^  Repo$/ })).toBeDefined();
  expect(runPosts(seen)).toEqual([]);
  expect(prompt.text).toBe("the retry test flakes on CI");
  expect(receipts(seen.toasts)).toEqual([]);
  await ui.unmount();
});

test("Live off with a Live After work asks once, and a yes turns it on through the separate route, then files", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  liveOnly();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  // The one question, with two answers; nothing is turned on and nothing is filed while it waits.
  expect(await ui.find({ type: "Text", text: /needs Live delivery, and it is off/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: "Turn on Live delivery and continue" })).toBeDefined();
  expect(await ui.find({ type: "Text", text: "Go back to After work" })).toBeDefined();
  expect(trustPosts(seen)).toEqual([]);
  expect(runPosts(seen)).toEqual([]);
  await ui.press({ key: "step:live:0" });
  await clock.settle();
  expect(trustPosts(seen)).toEqual([{ path: "/dispatch/launcher/trust", body: { sessionId: "s1", op: "enable-live" } }]);
  expect(runPosts(seen)).toHaveLength(1);
  expect(seen.toasts).toContain("Started: Fix flaky retry test");
  await ui.unmount();
});

test("going back from the Live delivery question never turns it on, and the words come back", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  liveOnly();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  await ui.press({ key: "step:live:1" });
  await clock.settle();
  expect(trustPosts(seen)).toEqual([]);
  expect(runPosts(seen)).toEqual([]);
  expect(await ui.find({ type: "Text", text: /needs Live delivery/ })).toBeUndefined();
  // After work, though it has one choice, is where "Go back to After work" goes.
  expect(await ui.find({ type: "Text", text: /^  After work$/ })).toBeDefined();
  expect(prompt.text).toBe("the retry test flakes on CI");
  expect(receipts(seen.toasts)).toEqual([]);
  await ui.unmount();
});

test("Live already on, or an After work that does not need it, asks nothing", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  answers.choices = { ...answers.choices, liveEnabled: true, afterWork: [{ value: "wf-live", label: "Live Review", default: true, needsLive: true }] };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /needs Live delivery/ })).toBeUndefined();
  expect(trustPosts(seen)).toEqual([]);
  expect(runPosts(seen)).toHaveLength(1);
  await ui.unmount();
});

test("the backlog says it is saving, and a saved task gets no running notice", async ($, on) => {
  const holds = { "/dispatch/run": gate() };
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" }, 0, holds);
  solo();
  answers.run = { status: 200, body: { ...RUN_OK, shelved: true } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "later");
  await holds["/dispatch/run"].reached;
  holds["/dispatch/run"].release();
  await clock.settle();
  expect(seen.toasts).toContain("Saved to the backlog: Fix flaky retry test");
  expect(await ui.find({ type: "Text", text: / is running · / })).toBeUndefined();
  await ui.unmount();
});

test("a launch that fails after the task was created gets a notice with the daemon's reason", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  answers.status = { status: 200, body: { outcome: "refused", taskStatus: "failed", reason: "the worktree could not be created", task: { id: "t1", title: "Fix flaky retry test", callSign: "Nova" } } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(seen.toasts).toContain("Started: Fix flaky retry test");
  expect(await ui.find({ type: "Text", text: /Nova did not start: the worktree could not be created/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: / is running · / })).toBeUndefined();
  await ui.press({ key: "launcher:notice:dismiss" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /did not start/ })).toBeUndefined();
  await ui.unmount();
});

test("a launch still starting is read again until the session is confirmed running", async ($, on) => {
  const { clock, prompt } = world(on);
  solo();
  answers.status = { status: 200, body: { outcome: "starting", taskStatus: "dispatching", step: "launch", task: { id: "t1", title: "Fix flaky retry test" } } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: / is running · / })).toBeUndefined();
  answers.status = { status: 200, body: { ...RUNNING, task: { id: "t1", title: "Fix flaky retry test" } } };
  await clock.advance(2_000);
  await clock.settle();
  // No call sign yet: the title names it.
  expect(await ui.find({ type: "Text", text: /Fix flaky retry test is running · Fix a bug · mission-control/ })).toBeDefined();
  await ui.unmount();
});

test("a refusal returns to the step it concerns with every choice and the prompt text kept", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  answers.run = { status: 400, body: { error: "\"opus-9\" is not a Claude Code model", code: "invalid" } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /"opus-9" is not a Claude Code model/ })).toBeDefined();
  // The Model step has one row and one effort here, so it is skipped: the Prompt shows the sentence, choices kept.
  expect(await ui.find({ type: "Text", text: /Fix a bug · Bug Fix Review · Opus 5\.5 \(high\) · mission-control/ })).toBeDefined();
  expect(prompt.text).toBe("the retry test flakes on CI");
  expect(receipts(seen.toasts)).toEqual([]);
  await ui.unmount();
});

test("a Live delivery that could not be turned on shows the daemon's reason, files nothing and keeps the words", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  liveOnly();
  answers.trust = { status: 409, body: { error: "Live delivery is managed by your administrator.", code: "refused" } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  await ui.press({ key: "step:live:0" });
  await clock.settle();
  expect(trustPosts(seen)).toEqual([{ path: "/dispatch/launcher/trust", body: { sessionId: "s1", op: "enable-live" } }]);
  expect(await ui.find({ type: "Text", text: /Live delivery was not turned on\. Live delivery is managed by your administrator\./ })).toBeDefined();
  expect(runPosts(seen)).toEqual([]);
  expect(prompt.text).toBe("the retry test flakes on CI");
  expect(receipts(seen.toasts)).toEqual([]);
  await ui.unmount();
});

test("Live delivery is read as it is now: turned off since the steps opened, Enter still asks", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  // The steps open with Live on and a Live After work; by Enter the operator has turned it off.
  answers.choices = { ...answers.choices, liveEnabled: true, afterWork: [{ value: "wf-live", label: "Live Review", default: true, needsLive: true }] };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  answers.choices = { ...answers.choices, liveEnabled: false };
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /needs Live delivery, and it is off/ })).toBeDefined();
  expect(runPosts(seen)).toEqual([]);
  await ui.unmount();
});

test("a yes continues only when the daemon confirms Live delivery is on", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  liveOnly();
  answers.trust = { status: 200, body: { ...TRUST_OK, liveEnabled: false } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  await ui.press({ key: "step:live:0" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Live delivery was not turned on\. The daemon reports that Live delivery is still off\./ })).toBeDefined();
  expect(runPosts(seen)).toEqual([]);
  expect(prompt.text).toBe("the retry test flakes on CI");
  await ui.unmount();
});

test("a launch status that cannot be read once is read again, and the notice still comes", async ($, on) => {
  const { clock, seen, prompt } = world(on);
  solo();
  answers.status = { status: 503, body: { error: "busy" } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: / is running · / })).toBeUndefined();
  answers.status = { status: 200, body: RUNNING };
  await clock.advance(2_000);
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Nova is running · Fix a bug · mission-control/ })).toBeDefined();
  expect(seen.toasts).toContain("Started: Fix flaky retry test");
  await ui.unmount();
});

test("a notice stays visible beside a launcher opened while the task was starting", async ($, on) => {
  const { clock, prompt } = world(on);
  solo();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "x");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Nova is running/ })).toBeDefined();
  // A second dispatch opens: the first task's result is still on screen.
  await $.command.run(DISPATCH("bugfix another thing"));
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Describe the bug below/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Nova is running/ })).toBeDefined();
  await ui.unmount();
});

test("saving to the backlog: the line says saving, the request shelves, and the receipt says saved", async ($, on) => {
  const holds = { "/dispatch/run": gate() };
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" }, 0, holds);
  solo();
  answers.run = { status: 200, body: { ...RUN_OK, shelved: true } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  prompt.text = "later";
  // The kit cannot raise the prompt's ctrl+q (`decideKey` covers it); the row beside the hint does the same save.
  await ui.press({ key: "step:backlog" });
  await holds["/dispatch/run"].reached;
  expect(await ui.find({ type: "Text", text: /Saving Fix a bug in mission-control to the backlog…/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Starting Fix a bug/ })).toBeUndefined();
  expect(runPosts(seen)[0]?.body).toMatchObject({ prompt: "later", shelve: true });
  holds["/dispatch/run"].release();
  await clock.settle();
  expect(seen.toasts).toContain("Saved to the backlog: Fix flaky retry test");
  expect(await ui.find({ type: "Text", text: / is running · / })).toBeUndefined();
  await ui.unmount();
});

test("a later registration saying the launcher is off does not close the Task type menu /mission-control-dispatch opened", async ($, on) => {
  const { clock } = world(on, { ...REGISTRATION, offerLauncher: false, launcherMenu: false }, { text: "" }, MID_SESSION);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.command.run({ ...DISPATCH(""), command: "mission-control-dispatch" });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeDefined();
  // Another registration answers launcherMenu: false again (as the poller's and /mission-dispatch's do).
  await $.command.run(DISPATCH(""));
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /What's next\?/ })).toBeDefined();
  await ui.unmount();
});

test("a second launch adds its own notice: the first launch's failure stays until it is dismissed", async ($, on) => {
  const { clock, prompt } = world(on);
  solo();
  answers.status = { status: 200, body: { outcome: "refused", taskStatus: "failed", reason: "the worktree could not be created", task: { id: "t1", title: "Fix flaky retry test", callSign: "Nova" } } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  answers.status = { status: 200, body: { ...RUNNING, task: { id: "t2", title: "Second task", callSign: "Vega" } } };
  await $.command.run(DISPATCH("bugfix another thing"));
  await clock.settle();
  await send($, prompt, "another description");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Nova did not start: the worktree could not be created/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /Vega is running · Fix a bug · mission-control/ })).toBeDefined();
  await ui.unmount();
});

test("Save to the backlog over a collapsed paste waits for the submission that expands it, and files nothing now", async ($, on) => {
  const { clock, seen, prompt } = world(on, REGISTRATION, { text: "" });
  solo();
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  prompt.text = "[Pasted text #1 +40 lines]";
  await ui.press({ key: "step:backlog" });
  await clock.settle();
  expect(runPosts(seen)).toHaveLength(0);
  expect(seen.toasts).toContain("The pasted text is saved to the backlog when you press Enter.");
  await ui.unmount();
});

test("a run request the daemon never answered says the task may already exist, and a plain refusal does not", async ($, on) => {
  const { clock, prompt } = world(on);
  solo();
  answers.run = { status: 502, body: { error: "bad gateway" } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /may already have been created: check the backlog or `mctl ls`/ })).toBeDefined();
  answers.run = { status: 400, body: { error: "\"opus-9\" is not a Claude Code model", code: "invalid" } };
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /may already have been created/ })).toBeUndefined();
  await ui.unmount();
});

test("a launch still starting when the wait ends is named in a notice, not left without a word", async ($, on) => {
  const { clock, prompt } = world(on);
  solo();
  answers.status = { status: 200, body: { outcome: "starting", taskStatus: "dispatching", step: "launch", task: { id: "t1", title: "Fix flaky retry test" } } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  await clock.advance(125_000);
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Fix flaky retry test is still starting. Check it with `mctl ls`/ })).toBeDefined();
  await ui.unmount();
});

test("a session that ends while a launch is still being read gets no notice for it", async ($, on) => {
  const { clock, prompt } = world(on);
  solo();
  answers.status = { status: 200, body: { outcome: "starting", taskStatus: "dispatching", step: "launch", task: { id: "t1", title: "Fix flaky retry test" } } };
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "launcher:kind:bugfix" });
  await clock.settle();
  await send($, prompt, "the retry test flakes on CI");
  await clock.settle();
  // The last read starts at 120 s and pauses 1.5 s: the session ends inside that pause.
  await clock.advance(120_500);
  await $.session.end({ reason: "prompt_input_exit", sessionId: "s1", resume: { id: "s1" } });
  await clock.advance(3_000);
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /is still starting/ })).toBeUndefined();
  await ui.unmount();
});
