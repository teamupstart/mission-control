// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// The launcher as the engine runs it: the first menu in the band on a fresh start, its rows pressed,
// the step launcher that a kind opens (After work, Model and Effort, Repo, then the Prompt) filing
// through `POST /dispatch/run`, and Claude's `start_dispatch` call confirmed on the filing line. The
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
const DRAFT = {
  draftId: "d1", repoRoot: "/work/mission-control", kind: "bugfix", kindLabel: "bugfix", afterWork: "Bug Fix Review",
  afterWorkApplies: true, words: "", context: null, needs: [], brief: "", text: "",
};
const OPTIONS = {
  questions: [{ id: "after-work", header: "After work", question: "What runs after the work?", options: [{ value: "wf-bug", label: "Bug Fix Review", description: "Default for bugfix" }, { value: "none", label: "None" }] }],
  agents: [{ value: "claude", label: "Claude Code", defaultModel: "Opus 5.5" }, { value: "codex", label: "Codex", defaultModel: "GPT-6.2 Sol" }],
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
/** When set, the daemon answers every options request with this instead of `OPTIONS`. */
const optionsOverride: { current: unknown } = { current: null };
/** The person's keybindings file, as the mod reads it for the chip's chord hint. */
const KEYBINDINGS = JSON.stringify({ bindings: [{ context: "Chat", bindings: { "ctrl+x a": "command:mission-key-agent", "ctrl+x m": "command:mission-key-model", "ctrl+x w": "command:mission-key-after-work" } }] });

/**
 * The engine beneath the mod; `posts` records every POST body by path, `toasts` every toast, `logs`
 * every transcript line. `holds` keeps the daemon's answer to a path until the test releases it.
 */
function world(on: On, registration = REGISTRATION, prompt = { text: "" }, turns = 0, holds: Record<string, Gate> = {}, confirm: unknown = { choice: "start", taskId: "t1", started: true }) {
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
    const refused = confirm === "refused" && path === "/dispatch/drafts/d1/confirm";
    if (refused) return { value: { status: 400, ok: false, headers: {}, text: JSON.stringify({ error: "unknown repository nope" }) } };
    // A refusal that is not about the repository, so the chip stays as it is and the words come back to the box.
    if (confirm === "busy" && path === "/dispatch/drafts/d1/confirm") return { value: { status: 409, ok: false, headers: {}, text: JSON.stringify({ error: "Mission Control is busy" }) } };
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
      : path.startsWith("/dispatch/dispatch-options") ? (optionsOverride.current ?? OPTIONS)
      : path === "/dispatch/drafts/d1/confirm" ? confirm
      : path === "/dispatch/drafts" ? DRAFT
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
  expect(await ui.find({ key: "chip:working" })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /⏎/ })).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /dropped/ })).toBeUndefined();
  expect(receipts(seen.toasts)).toEqual([]);
  expect(receipts(seen.logs)).toEqual([]);

  holds["/dispatch/run"].release();
  await clock.settle();
  expect(receipts(seen.logs)).toEqual(["Started: Fix flaky retry test"]);
  expect(seen.toasts).toContain("Started: Fix flaky retry test");
  expect(await ui.find({ key: "chip:progress" })).toBeUndefined();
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
  expect(await ui.find({ key: "chip:progress" })).toBeUndefined();
  // The launcher is back on Repo, the step the refusal concerns, and the words are in the box.
  expect(await ui.find({ type: "Text", text: /^  Repo$/ })).toBeDefined();
  expect(prompt.text).toBe("the retry test flakes on CI");
  expect(seen.opened).toEqual([]);
  expect(receipts(seen.logs)).toEqual([]);
  expect(receipts(seen.toasts)).toEqual([]);
  await ui.unmount();
});

test("Claude's first start_dispatch call answers at once with a summary and files nothing", async ($, on) => {
  const { clock, seen } = world(on, { ...REGISTRATION, offerLauncher: false });
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(seen.tools).toEqual(["start_dispatch", "workflow_fix"]);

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

test("the intent nudge reaches a real request and not a prompt about Mission Control", async ($, on) => {
  const { clock } = world(on, { ...REGISTRATION, offerLauncher: false });
  on("prompt.submit", (_, e) => ({ text: e.text, context: e.context }));
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const request = await $.prompt.submit({ text: "run this in mission control", origin: { kind: "composer" } });
  expect(JSON.stringify(request)).toContain("Call start_dispatch with intent now only if it does");
  const about = await $.prompt.submit({ text: "Explain how start_dispatch interferes with my prompts in Mission Control", origin: { kind: "composer" } });
  expect(JSON.stringify(about)).not.toContain("only if it does");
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

test("turning the preview off refuses a pending confirm, and turning it back on does not revive the proposal", async ($, on) => {
  // The world answers every registration from this object, so changing it is the operator changing the flag.
  const registration = { ...REGISTRATION };
  const { clock, seen } = world(on, registration, { text: "" }, MID_SESSION);
  promptEnters(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(seen.tools).toEqual(["start_dispatch", "workflow_fix"]);
  await $.tool.run({ tool: TOOL, brief: "the retry test flakes", kind: "bugfix" });
  await $.prompt.submit({ text: "yes, go ahead", origin: { kind: "composer" } });
  await clock.settle();

  registration.launcherMenu = false;
  registration.offerLauncher = false;
  // A fresh registration is what the daemon's new answer reaches the launcher through.
  await $.command.run(DISPATCH(""));
  await clock.settle();
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mc-1" }))).toMatch(/preview is turned off/);
  expect(resultText(await $.tool.run({ tool: TOOL, brief: "another", kind: "bugfix" }))).toMatch(/preview is turned off/);
  expect(seen.posts.some((post) => post.path === "/dispatch/drafts")).toBe(false);

  registration.launcherMenu = true;
  registration.offerLauncher = true;
  await $.command.run(DISPATCH(""));
  await clock.settle();
  // The proposal made before the flag went off is gone: it needs a new proposal and a new reply.
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mc-1" }))).toMatch(/not the latest proposal/);
  expect(seen.posts.some((post) => post.path === "/dispatch/drafts")).toBe(false);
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

test("a confirm checks the flag as it is now: turned off in Settings since the proposal, nothing starts", async ($, on) => {
  const registration = { ...REGISTRATION };
  const { clock, seen } = world(on, registration, { text: "" }, MID_SESSION);
  promptEnters(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.tool.run({ tool: TOOL, brief: "the retry test flakes", kind: "bugfix" });
  await $.prompt.submit({ text: "yes, go ahead", origin: { kind: "composer" } });
  await clock.settle();

  // The operator turns the preview off. No registration follows on its own: the approval is the next thing.
  registration.launcherMenu = false;
  registration.offerLauncher = false;
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mc-1" }))).toMatch(/preview is turned off/);
  expect(seen.posts.some((post) => post.path === "/dispatch/drafts")).toBe(false);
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

test("start_dispatch refuses an agent or model that is not offered in the first call: no proposal, nothing to confirm", async ($, on) => {
  const { clock, seen } = world(on);
  promptEnters(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const badAgent = resultText(await $.tool.run({ tool: TOOL, brief: "the retry test flakes", kind: "bugfix", agent: "pi" }));
  expect(badAgent).toMatch(/not an agent that can run this task now\. The choices are: Claude Code, Codex/);
  const badModel = resultText(await $.tool.run({ tool: TOOL, brief: "the retry test flakes", kind: "bugfix", agent: "codex", model: "Opus 5.5" }));
  expect(badModel).toMatch(/is not a Codex model\. The choices are: Default, GPT-6\.2 Astra/);
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  // No refusal set a pending proposal, and none consumed a code: the first real proposal is mc-1.
  expect(resultText(await $.tool.run({ tool: TOOL, confirm: "mc-1" }))).toMatch(/not the latest proposal/);
  expect(seen.posts.some((post) => post.path === "/dispatch/drafts")).toBe(false);
  const good = resultText(await $.tool.run({ tool: TOOL, brief: "the retry test flakes", kind: "bugfix" }));
  expect(good).toContain('confirm: "mc-1"');
  expect(good).not.toMatch(/Agent:|Model:/);
});

test("a confirmed start_dispatch with an agent and model files the draft on them", async ($, on) => {
  const { clock, seen } = world(on);
  promptEnters(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const proposed = resultText(await $.tool.run({ tool: TOOL, brief: "the retry test flakes", kind: "bugfix", agent: "Codex", model: "GPT-6.2 Sol" }));
  expect(proposed).toContain("Agent: Codex");
  expect(proposed).toContain("Model: GPT-6.2 Sol");
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  await $.tool.run({ tool: TOOL, confirm: "mc-1" });
  await clock.settle();
  expect(seen.posts.find((post) => post.path === "/dispatch/drafts")?.body).toMatchObject({ kind: "bugfix", agent: "codex", model: "gpt-6.2-sol" });
});

// The tool-call card (`task-proposal-card`): what `launcherTool` records for the transcript row, and how the
// registered `ui.render` hook draws it or leaves the row alone. The card's own wording is covered by
// `test/modv2-launcher-card.test.ts`; these drive the real tool and hook.
const CARD_ON = { ...REGISTRATION, dispatchCard: true };
const FIRST = { brief: "the retry test flakes", title: "Fix flaky retry test", kind: "bugfix", context: "poller.ts line 40" };
const row = (id: string, input: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  plugin: "mission-controller",
  surface: "terminal",
  component: "ToolUse",
  requestId: id,
  props: { tool_use_id: id, tool: TOOL, input, isRunning: false, isErrored: false, isInterrupted: false, isExpanded: false, ...over },
});
/** The first call, the person's reply and the confirm, as Claude runs them; answers each call's text. */
async function runFlow($, clock, ids: [string, string] = ["toolu_1", "toolu_2"], code = "mc-1") {
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const proposed = resultText(await $.tool.run({ tool: TOOL, tool_use_id: ids[0], ...FIRST }));
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  const confirmed = resultText(await $.tool.run({ tool: TOOL, tool_use_id: ids[1], confirm: code }));
  await clock.settle();
  return { proposed, confirmed };
}
const drawn = async ($, props, pattern) => {
  const ui = await $.ui.mount(props);
  const found = await ui.find({ type: "Text", text: pattern });
  await ui.unmount();
  return found !== undefined;
};

test("with the card preview on, the tool records the proposal by code and each call by id, and answers as before", async ($, on) => {
  const { clock, seen } = world(on, CARD_ON);
  promptEnters(on);
  const { proposed, confirmed } = await runFlow($, clock);
  expect(proposed).toMatch(/^Not created yet\./);
  expect(proposed).toContain('call start_dispatch with only confirm: "mc-1"');
  expect(confirmed).toMatch(/Started|started/);
  expect(seen.posts.some((post) => post.path === "/dispatch/drafts")).toBe(true);
  // The first row draws from the proposal recorded under its id, the confirm row from the one recorded under its code.
  expect(await drawn($, row("toolu_1", { ...FIRST }, { output: proposed }), /Proposed a bugfix task: Fix flaky retry test\./)).toBe(true);
  expect(await drawn($, row("toolu_2", { confirm: "mc-1" }, { output: confirmed }), /Started bugfix task: Fix flaky retry test/)).toBe(true);
  expect(await drawn($, row("toolu_2", { confirm: "mc-1" }, { isRunning: true }), /Starting your bugfix task\.\.\./)).toBe(true);
});

test("with the card preview off, nothing is recorded and the answers are the same text", async ($, on) => {
  const { clock } = world(on, REGISTRATION);
  promptEnters(on);
  const off = await runFlow($, clock);
  // Same call on the same data with the preview on, in its own world below, must answer these exact strings.
  expect(off.proposed).toMatch(/^Not created yet\./);
  expect(await drawn($, row("toolu_1", { ...FIRST }, { output: off.proposed }), /Proposed a/)).toBe(false);
  expect(await drawn($, row("toolu_2", { confirm: "mc-1" }, { output: off.confirmed }), /Started bugfix task/)).toBe(false);
});
test("the answers are byte for byte the same with the preview on and off", async ($, on) => {
  // One world, both configurations: the registration answer is read each time the session starts, so the
  // second flow runs with the preview switched on. The only text that may differ is the proposal's own code.
  const registration = { ...REGISTRATION, dispatchCard: false };
  const { clock } = world(on, registration);
  promptEnters(on);
  const off = await runFlow($, clock, ["toolu_1", "toolu_2"], "mc-1");
  registration.dispatchCard = true;
  const enabled = await runFlow($, clock, ["toolu_3", "toolu_4"], "mc-2");
  const code = (text: string) => text.replace(/mc-\d+/g, "mc-N");
  expect(code(enabled.proposed)).toBe(code(off.proposed));
  expect(code(enabled.confirmed)).toBe(code(off.confirmed));
  // And the preview really was on for the second flow.
  expect(await drawn($, row("toolu_3", { ...FIRST }, { output: enabled.proposed }), /Proposed a bugfix task/)).toBe(true);
});

test("a refused confirm is recorded as refused and its row reads as an error", async ($, on) => {
  const { clock } = world(on, CARD_ON);
  promptEnters(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const proposed = resultText(await $.tool.run({ tool: TOOL, tool_use_id: "toolu_1", ...FIRST }));
  // Before any reply: refused, nothing created.
  const tooSoon = resultText(await $.tool.run({ tool: TOOL, tool_use_id: "toolu_2", confirm: "mc-1" }));
  expect(tooSoon).toMatch(/has not replied/);
  expect(await drawn($, row("toolu_2", { confirm: "mc-1" }, { output: tooSoon }), /Could not start the bugfix task: The person has not replied/)).toBe(true);
  // A wrong code: refused, and it names no proposal, so the row stays as it is.
  const wrong = resultText(await $.tool.run({ tool: TOOL, tool_use_id: "toolu_3", confirm: "mc-0" }));
  expect(wrong).toMatch(/not the latest proposal/);
  expect(await drawn($, row("toolu_3", { confirm: "mc-0" }, { output: wrong }), /Started|Starting|Proposed/)).toBe(false);
  expect(proposed).toMatch(/^Not created yet\./);
});

test("the ToolUse hook leaves other tools, the preview off, ctrl+o and a card that cannot read the row to the default row", async ($, on) => {
  const { clock } = world(on, CARD_ON);
  promptEnters(on);
  const { proposed } = await runFlow($, clock);
  const card = /Proposed a bugfix task/;
  expect(await drawn($, row("toolu_1", { ...FIRST }, { output: proposed }), card)).toBe(true);
  // Another tool is never drawn as a card, even with the same input.
  expect(await drawn($, row("toolu_1", { ...FIRST }, { output: proposed, tool: "mcp__other__thing" }), card)).toBe(false);
  // ctrl+o and --verbose draw the raw row.
  expect(await drawn($, row("toolu_1", { ...FIRST }, { output: proposed, isExpanded: true }), card)).toBe(false);
  // Input of an unexpected shape throws nothing and draws the default row.
  for (const input of [null, "text", [], {}, { brief: 7 }]) {
    expect(await drawn($, row("toolu_9", input, { output: proposed }), card)).toBe(false);
  }
});

test("with the preview off the ToolUse hook leaves a start_dispatch row to the default", async ($, on) => {
  const { clock } = world(on, REGISTRATION);
  promptEnters(on);
  const { proposed } = await runFlow($, clock);
  expect(await drawn($, row("toolu_1", { ...FIRST }, { output: proposed }), /Proposed a bugfix task|Preparing a/)).toBe(false);
  expect(await drawn($, row("toolu_1", { ...FIRST }, { isRunning: true }), /Preparing a/)).toBe(false);
});


// The "Added by Mission Control" band under a started task's row. The worker session id comes from the
// confirm result, the sections from `GET /dispatch/workers/{id}/launch-context`. Drawing and wording are
// covered by `test/modv2-launch-band.test.ts`; these drive the tool, the daemon read and the hook.
const STARTED = { choice: "start", taskId: "t1", started: true, workerSessionId: "worker-1" };
const SECTION = (over: Record<string, unknown>) => ({ id: "x", label: "Section", token: "section", state: "sent", detail: "", bytes: 10, text: "body", format: "text", note: null, ...over });
const LAUNCH = {
  sessionId: "worker-1",
  bytes: 30,
  sections: [
    SECTION({ id: "standing", label: "Standing instructions", token: "standing instructions", text: "Always run the tests." }),
    SECTION({ id: "skill", label: "Task skill", token: "bugfix skill", state: "skipped", text: null, note: "too large to send" }),
  ],
};
const BAND_LINE = /Added by Mission Control/;
/** Draws the row, waits for the read it starts, and draws it again: the band lands on the second draw. */
async function drawnTwice($, clock, props, pattern) {
  const first = await drawn($, props, pattern);
  await clock.settle();
  const second = await drawn($, props, pattern);
  return { first, second };
}

test("a started task's row gets the band from the worker route, with the problem section first and in amber", async ($, on) => {
  workerRead.paths = [];
  workerRead.current = { status: 200, body: LAUNCH };
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, STARTED);
  promptEnters(on);
  const { confirmed } = await runFlow($, clock);
  const props = row("toolu_2", { confirm: "mc-1" }, { output: confirmed });
  const result = await drawnTwice($, clock, props, BAND_LINE);
  expect(result.second).toBe(true);
  expect(workerRead.paths).toEqual(["/dispatch/workers/worker-1/launch-context?session=s1"]);
  // The collapsed line names the skipped section first.
  const ui = await $.ui.mount(props);
  const tokens = await ui.findAll({ type: "Text", text: /^ · / });
  expect(tokens.map((t) => t.text)).toEqual([" · bugfix skill", " · standing instructions"]);
  expect(await ui.find({ type: "Text", text: /Always run the tests\./ })).toBeUndefined();
  await ui.unmount();
});

test("the band is read once per worker, and not for ctrl+o, a running call or a call that was not recorded", async ($, on) => {
  workerRead.paths = [];
  workerRead.current = { status: 200, body: LAUNCH };
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, STARTED);
  promptEnters(on);
  const { confirmed } = await runFlow($, clock);
  const props = row("toolu_2", { confirm: "mc-1" }, { output: confirmed });
  await drawnTwice($, clock, props, BAND_LINE);
  await drawn($, props, BAND_LINE);
  expect(workerRead.paths.length).toBe(1);
  expect(await drawn($, row("toolu_2", { confirm: "mc-1" }, { output: confirmed, isExpanded: true }), BAND_LINE)).toBe(false);
  expect(await drawn($, row("toolu_2", { confirm: "mc-1" }, { isRunning: true }), BAND_LINE)).toBe(false);
  expect(await drawn($, row("toolu_2", { confirm: "mc-1" }, { output: confirmed, isInterrupted: true }), BAND_LINE)).toBe(false);
  // Another call id was never recorded: no source for a worker id, so the row is left alone.
  expect((await drawnTwice($, clock, row("toolu_77", { confirm: "mc-1" }, { output: confirmed }), BAND_LINE)).second).toBe(false);
  expect(workerRead.paths.length).toBe(1);
});

async function rowStaysAsItWas($, on, reply, confirm) {
  workerRead.paths = [];
  workerRead.current = reply;
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, confirm);
  promptEnters(on);
  const { confirmed } = await runFlow($, clock);
  const result = await drawnTwice($, clock, row("toolu_2", { confirm: "mc-1" }, { output: confirmed }), BAND_LINE);
  expect(result).toEqual({ first: false, second: false });
}

test("a refused read leaves the row as Claude Code draws it", async ($, on) => {
  await rowStaysAsItWas($, on, { status: 409, body: { error: "gone", code: "session_not_live" } }, STARTED);
});

test("an answer this build cannot read leaves the row as it was", async ($, on) => {
  await rowStaysAsItWas($, on, { status: 200, body: { nonsense: true } }, STARTED);
});

test("a confirm that names no worker session reads nothing and leaves the row as it was", async ($, on) => {
  await rowStaysAsItWas($, on, { status: 200, body: LAUNCH }, { choice: "start", taskId: "t1", started: true });
  expect(workerRead.paths).toEqual([]);
});

test("a task saved to the backlog has no worker, so its row gets no band", async ($, on) => {
  await rowStaysAsItWas($, on, { status: 200, body: LAUNCH }, { choice: "backlog", taskId: "t1", started: false });
  expect(workerRead.paths).toEqual([]);
});

test("a band opens to each section's text, problems first, and closes again", async ($, on) => {
  workerRead.current = { status: 200, body: LAUNCH };
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, STARTED);
  promptEnters(on);
  const { confirmed } = await runFlow($, clock);
  const props = row("toolu_2", { confirm: "mc-1" }, { output: confirmed });
  await drawnTwice($, clock, props, BAND_LINE);
  const ui = await $.ui.mount(props);
  const toggle = await ui.find({ type: "Button", label: "Show what was added" });
  expect(toggle).toBeDefined();
  await ui.press(toggle);
  await clock.settle();
  expect(await ui.find({ type: "Text", text: "! Task skill (skipped): too large to send" })).toBeDefined();
  expect(await ui.find({ type: "Text", text: "Always run the tests." })).toBeDefined();
  expect(await ui.find({ type: "Button", label: "Hide what was added" })).toBeDefined();
  await ui.unmount();
});

test("the read is done while the tool runs, so the row's first draw has the band; a slow daemon is not waited for", async ($, on) => {
  workerRead.paths = [];
  workerRead.current = { status: 200, body: LAUNCH };
  const path = "/dispatch/workers/worker-1/launch-context?session=s1";
  const holds = { [path]: gate() };
  const registration = { ...REGISTRATION };
  const { clock } = world(on, registration, undefined, 0, holds, STARTED);
  promptEnters(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.tool.run({ tool: TOOL, tool_use_id: "toolu_1", ...FIRST });
  await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
  // The confirm holds on the daemon's read; the call answers after the wait, not when the daemon does.
  const confirming = $.tool.run({ tool: TOOL, tool_use_id: "toolu_2", confirm: "mc-1" });
  await holds[path].reached;
  await clock.advance(2_500);
  const confirmed = resultText(await confirming);
  const props = row("toolu_2", { confirm: "mc-1" }, { output: confirmed });
  const ui = await $.ui.mount(props);
  // The first completed draw has no band yet: the daemon had not answered.
  expect(await ui.find({ type: "Text", text: BAND_LINE })).toBeUndefined();
  holds[path].release();
  await clock.settle();
  // The same mounted row gains it when the read lands (a fullscreen, which can redraw).
  expect(await ui.find({ type: "Text", text: BAND_LINE })).toBeDefined();
  await ui.unmount();

  // Headless mode turned off: the cached sections are no longer drawn.
  registration.launcherMenu = false;
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(await drawn($, row("toolu_2", { confirm: "mc-1" }, { output: confirmed }), BAND_LINE)).toBe(false);
});

test("a task whose daemon answers in time has its band on the row's very first draw", async ($, on) => {
  workerRead.paths = [];
  workerRead.current = { status: 200, body: LAUNCH };
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, STARTED);
  promptEnters(on);
  const { confirmed } = await runFlow($, clock);
  // The read happened inside the tool call, before any row was drawn.
  expect(workerRead.paths.length).toBe(1);
  expect(await drawn($, row("toolu_2", { confirm: "mc-1" }, { output: confirmed }), BAND_LINE)).toBe(true);
  expect(workerRead.paths.length).toBe(1);
});

test("an opened band shows a section longer than the inbox card's display budget in full", async ($, on) => {
  const long = Array.from({ length: 6000 }, (_, i) => "line " + i).join("\n") + "\nTHE-LAST-LINE";
  workerRead.current = { status: 200, body: { ...LAUNCH, sections: [SECTION({ id: "si", label: "Standing instructions", token: "standing instructions", text: long })] } };
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, STARTED);
  promptEnters(on);
  const { confirmed } = await runFlow($, clock);
  const props = row("toolu_2", { confirm: "mc-1" }, { output: confirmed });
  await drawnTwice($, clock, props, BAND_LINE);
  const ui = await $.ui.mount(props);
  await ui.press(await ui.find({ type: "Button", label: "Show what was added" }));
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /THE-LAST-LINE$/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /cut here/ })).toBeUndefined();
  await ui.unmount();
});

test("/mission-control-added prints the details from the keyboard, with no click, and leaves the row alone", async ($, on) => {
  workerRead.current = { status: 200, body: LAUNCH };
  const { clock, seen } = world(on, REGISTRATION, undefined, 0, {}, STARTED);
  promptEnters(on);
  const { confirmed } = await runFlow($, clock);
  expect(seen.commands).toContain("mission-control-added");
  const props = row("toolu_2", { confirm: "mc-1" }, { output: confirmed });
  await drawnTwice($, clock, props, BAND_LINE);
  const ui = await $.ui.mount(props);
  // The line names the command, so a person on the classic renderer knows how to read it.
  expect(await ui.find({ type: "Text", text: /\/mission-control-added 1 to read/ })).toBeDefined();
  const printed = JSON.stringify(await $.command.run({ command: "mission-control-added", args: "" }));
  expect(printed).toMatch(/! Task skill \(skipped\): too large to send/);
  expect(printed).toMatch(/Always run the tests\./);
  // Problems come before the sent section's text.
  expect(printed.indexOf("! Task skill")).toBeLessThan(printed.indexOf("Always run the tests."));
  await clock.settle();
  // Printing is not opening: the row's band is as it was.
  expect(await ui.find({ type: "Text", text: "Always run the tests." })).toBeUndefined();
  await ui.unmount();
});

test("/mission-control-added prints a task whose row was only ever drawn expanded, with no second read", async ($, on) => {
  workerRead.paths = [];
  workerRead.current = { status: 200, body: LAUNCH };
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, STARTED);
  promptEnters(on);
  const { confirmed } = await runFlow($, clock);
  // Ctrl+O draws the raw row, with no band.
  expect(await drawn($, row("toolu_2", { confirm: "mc-1" }, { output: confirmed, isExpanded: true }), BAND_LINE)).toBe(false);
  const printed = JSON.stringify(await $.command.run({ command: "mission-control-added", args: "" }));
  expect(printed).toMatch(/Always run the tests\./);
  expect(printed).not.toMatch(/still reading/);
  // The details are for the person alone: the home model's later turns never carry them.
  expect(printed).toContain("isTextDisplayOnly");
  expect(workerRead.paths.length).toBe(1);
});

test("/mission-control-added says a task number that has been dropped is no longer kept, and names the oldest kept", async ($, on) => {
  workerRead.paths = [];
  workerRead.current = { status: 200, body: LAUNCH };
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, STARTED);
  promptEnters(on);
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  for (let i = 1; i <= 41; i += 1) {
    await $.tool.run({ tool: TOOL, tool_use_id: "p" + i, ...FIRST });
    await $.prompt.submit({ text: "yes", origin: { kind: "composer" } });
    await $.tool.run({ tool: TOOL, tool_use_id: "c" + i, confirm: "mc-" + i });
  }
  await clock.settle();
  const run = async (args: string) => JSON.stringify(await $.command.run({ command: "mission-control-added", args }));
  const dropped = await run("1");
  expect(dropped).toMatch(/Task 1 is no longer kept/);
  expect(dropped).toMatch(/oldest now is task 2\./);
  expect(dropped).not.toMatch(/Always run the tests/);
  // Task 2 is still task 2, and a number beyond the newest is a usage error, not an expiry.
  expect(await run("2")).toMatch(/Always run the tests/);
  expect(await run("99")).toMatch(/Usage/);
});

test("/mission-control-added answers that Headless mode is off, and reads nothing, once the mode is off", async ($, on) => {
  workerRead.paths = [];
  workerRead.current = { status: 200, body: LAUNCH };
  const registration = { ...REGISTRATION };
  const { clock } = world(on, registration, undefined, 0, {}, STARTED);
  promptEnters(on);
  await runFlow($, clock);
  workerRead.paths = [];
  registration.launcherMenu = false;
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  const printed = JSON.stringify(await $.command.run({ command: "mission-control-added", args: "" }));
  expect(printed).toMatch(/Headless mode is off/);
  expect(printed).not.toMatch(/Always run the tests/);
  expect(workerRead.paths.length).toBe(0);
});

test("/mission-control-added with nothing read says so and changes nothing", async ($, on) => {
  workerRead.current = { status: 409, body: { error: "gone", code: "session_not_live" } };
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, STARTED);
  promptEnters(on);
  await runFlow($, clock);
  const command = async () => JSON.stringify(await $.command.run({ command: "mission-control-added", args: "" }));
  // Nothing has drawn the row yet, so the command reads it itself, and a refused read is said so.
  expect(await command()).toMatch(/could not be read/);
});

test("a mounted row loses its band when Headless mode is turned off, without a fresh mount", async ($, on) => {
  workerRead.current = { status: 200, body: LAUNCH };
  const registration = { ...REGISTRATION };
  const { clock } = world(on, registration, undefined, 0, {}, STARTED);
  promptEnters(on);
  const { confirmed } = await runFlow($, clock);
  const props = row("toolu_2", { confirm: "mc-1" }, { output: confirmed });
  await drawnTwice($, clock, props, BAND_LINE);
  const ui = await $.ui.mount(props);
  expect(await ui.find({ type: "Text", text: BAND_LINE })).toBeDefined();
  registration.launcherMenu = false;
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: BAND_LINE })).toBeUndefined();
  await ui.unmount();
});

test("/mission-control-added leaves an older task's band alone when the newest task has none to show", async ($, on) => {
  workerRead.current = { status: 200, body: LAUNCH };
  const started = { ...STARTED };
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, started);
  promptEnters(on);
  const first = await runFlow($, clock);
  await drawnTwice($, clock, row("toolu_2", { confirm: "mc-1" }, { output: first.confirmed }), BAND_LINE);
  // The next task starts on another worker whose read is refused.
  started.workerSessionId = "worker-2";
  workerRead.current = { status: 409, body: { error: "gone", code: "session_not_live" } };
  const second = await runFlow($, clock, ["toolu_3", "toolu_4"], "mc-2");
  await drawnTwice($, clock, row("toolu_4", { confirm: "mc-2" }, { output: second.confirmed }), BAND_LINE);
  expect(JSON.stringify(await $.command.run({ command: "mission-control-added", args: "" }))).toMatch(/could not be read/);
  // A number names a task: the first task's own command prints its own details.
  expect(JSON.stringify(await $.command.run({ command: "mission-control-added", args: "1" }))).toMatch(/Always run the tests\./);
  expect(JSON.stringify(await $.command.run({ command: "mission-control-added", args: "9" }))).toMatch(/Usage/);
});

test("a task that started without a named worker is still the newest, and the bare command changes no older band", async ($, on) => {
  workerRead.current = { status: 200, body: LAUNCH };
  const started = { ...STARTED };
  const { clock } = world(on, REGISTRATION, undefined, 0, {}, started);
  promptEnters(on);
  const first = await runFlow($, clock);
  await drawnTwice($, clock, row("toolu_2", { confirm: "mc-1" }, { output: first.confirmed }), BAND_LINE);
  delete started.workerSessionId;
  const second = await runFlow($, clock, ["toolu_3", "toolu_4"], "mc-2");
  expect(await drawn($, row("toolu_4", { confirm: "mc-2" }, { output: second.confirmed }), BAND_LINE)).toBe(false);
  expect(JSON.stringify(await $.command.run({ command: "mission-control-added", args: "" }))).toMatch(/could not be read/);
  const ui = await $.ui.mount(row("toolu_2", { confirm: "mc-1" }, { output: first.confirmed }));
  expect(await ui.find({ type: "Text", text: "Always run the tests." })).toBeUndefined();
  await ui.unmount();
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
