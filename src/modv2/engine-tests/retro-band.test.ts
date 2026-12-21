// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// The retro band as the engine runs it: `/mission-control-retros` opens it only with Headless mode on,
// as the registration answer says; open, it draws the daemon's retros above the prompt, a memory row
// pressed opens the reader pane beside the chat, a decision there closes it, and Submit sends every
// decision as one `answer_decisions` reply. The layout and wording are covered by
// `test/modv2-retro-band.test.ts`, the daemon's read by `test/home-dispatch-retro-band.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const DAEMON = "http://127.0.0.1:7317";
const REGISTRATION = {
  sessionId: "s1", repoRoot: "/work/mission-control", created: true, offerLauncher: false, launcherMenu: true,
  counts: { running: 0, waiting: 0 }, daemonVersion: "0.0.0", minModApi: 1, dashboardUrl: DAEMON,
};
const decision = (id: string) => ({ id, question: `Add ${id}?`, allowsText: true, options: [{ id: "add", label: "Commit this memory" }, { id: "skip", label: "Skip it" }] });
const FORM = {
  revisionHash: "h1",
  body: "## memory-one: Warm the fixture\nRun `npm run voice:fixtures` first.\n\nEvidence: turn 28.\n\n## memory-two: Build before smoke\nSmoke runs against dist.",
  decisions: [decision("memory-one"), decision("memory-two")],
};
const retro = (id: string, patch = {}) => ({
  id, title: id === "t1" ? "Auth token refresh" : "Voice caption alignment", worker: "Nova", repoRoot: "/work/mission-control", repoName: "mission-control", inThisRepo: true,
  stage: "started", stageAt: 1, because: [], startsAs: null, review: null, done: null, ...patch,
});
const reviewRetro = () => retro("t1", { stage: "review", review: { taskId: "retro-t1", reviewId: "rv1", form: structuredClone(FORM) } });
const offered = () => retro("t2", { stage: "offered", because: ["you steered it"], startsAs: "typed" });
const PR = "https://github.com/teamupstart/mission-control/pull/2461";
const DONE = retro("t3", {
  title: "Dispatch retry backoff", stage: "done", stageAt: 5,
  done: { memories: [{ id: "m1", title: "Backoff", decision: "commit", file: ".agents/memory/m1.md" }], landed: { branch: "feat/backoff", pullRequest: { number: 2461, url: PR }, followUp: true }, nothing: null },
});

const BAND = { plugin: "mission-controller", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 40, bodyColumns: 100, scroll: { offset: 0, bodyRows: 40 }, view: {} } } as const;
const READER = { plugin: "mission-controller", surface: "terminal", component: "Pane", requestId: "retro-memory", props: { title: "Retro memory", isFocused: true, bodyColumns: 70, placement: "dock", scroll: { offset: 0, bodyRows: 40 }, view: {} } } as const;

function world(on: On, options: { registration?: typeof REGISTRATION | null; env?: Record<string, string>; inbox?: unknown; fileText?: () => string } = {}) {
  const registration = options.registration === undefined ? REGISTRATION : options.registration;
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test", ...options.env });
  const seen = { paths: [] as string[], answers: [] as unknown[], retros: [] as unknown[], opened: [] as unknown[], closed: 0, prompt: "", bandDown: false, retroReply: null as null | Record<string, unknown>, answerReply: null as null | { status: number; body: unknown }, current: { retros: [reviewRetro(), offered()], history: [DONE], others: [] } };
  on("ui.log", () => ({ value: undefined }));
  on("ui.toast", () => ({ value: undefined }));
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("tool.register", (_, e) => ({ value: { tool: `mcp__mission-controller__${e.name}` } }));
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: 1 }));
  on("ui.panes", () => ({ value: [] }));
  on("ui.open", (_, e) => (seen.opened.push(e), { value: { isPlaced: true } }));
  on("ui.close", () => ((seen.closed += 1), { value: undefined }));
  on("prompt.read", () => ({ value: { text: seen.prompt, cursor: seen.prompt.length } }));
  on("fs.read", () => ({ value: options.fileText ? options.fileText() : "{}" }));
  on("http.fetch", async (_, e) => {
    const path = e.url.slice(DAEMON.length);
    seen.paths.push(path);
    const ok = (body: unknown) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } });
    if (registration === null) return { value: { status: 404, ok: false, headers: {}, text: JSON.stringify({ error: "This feature is disabled.", feature: "headless-mode" }) } };
    if (path.startsWith("/dispatch/sessions")) return ok(registration);
    if (path.startsWith("/dispatch/retros")) return seen.bandDown ? { value: { status: 500, ok: false, headers: {}, text: JSON.stringify({ error: "down" }) } } : ok(seen.current);
    if (path.startsWith("/dispatch/answers")) {
      seen.answers.push(JSON.parse(e.init.body));
      if (seen.answerReply) return { value: { status: seen.answerReply.status, ok: false, headers: {}, text: JSON.stringify(seen.answerReply.body) } };
      return ok({ reviewId: "rv1", taskId: "retro-t1", sent: "1. Commit this memory | 2. Skip it", at: 3 });
    }
    if (path.endsWith("/retro")) {
      seen.retros.push({ path, body: JSON.parse(e.init.body) });
      return ok({ taskId: path.split("/")[3], ...(seen.retroReply ?? { ok: true, outcome: "sent", message: "sent" }) });
    }
    if (path.startsWith("/dispatch/inbox")) return ok(options.inbox ?? { items: [], needsYou: [], counts: { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 }, slots: { used: 0, ceiling: 4 }, dashboardOnly: 0 });
    return ok({ residents: [], runs: [], history: [] });
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  return { clock, seen };
}

async function start($, clock) {
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
}
const text = async (ui, re) => (await ui.find({ type: "Text", text: re }))?.text;

test("the command opens the band on the daemon's retros: the review first, the offer next, finished ones after a divider", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  const opened = await $.command.run({ command: "mission-control-retros", args: "" });
  expect(opened.text).toMatch(/Retro band open/);
  await clock.settle();
  expect(seen.paths).toContain("/dispatch/retros?session=s1&history=3");

  const ui = await $.ui.mount(BAND);
  expect(await text(ui, /Auth token refresh/)).toBeDefined();
  expect(await text(ui, /Needs your review/)).toBeDefined();
  expect(await text(ui, /0 of 2 decided/)).toBeDefined();
  expect(await text(ui, /│ history/)).toBeDefined();
  expect(await text(ui, /\+ Any task/)).toBeDefined();
  // Nothing opened a pane by itself.
  expect(seen.opened).toEqual([]);
  await ui.unmount();

  const closed = await $.command.run({ command: "mission-control-retros", args: "" });
  expect(closed.text).toMatch(/closed/);
  const after = await $.ui.mount(BAND);
  expect(await text(after, /Auth token refresh/)).toBeUndefined();
  await after.unmount();
});

test("/mission-retro opens the same band", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  expect((await $.command.run({ command: "mission-retro", args: "" })).text).toMatch(/Retro band open/);
  await clock.settle();
  expect(seen.paths.some((path) => path.startsWith("/dispatch/retros"))).toBe(true);
});

test("with Headless mode off the command says so and opens nothing", async ($, on) => {
  const { clock, seen } = world(on, { registration: null });
  await start($, clock);
  const answer = await $.command.run({ command: "mission-control-retros", args: "" });
  expect(answer.text).toMatch(/part of Headless mode/);
  expect(seen.paths.some((path) => path.startsWith("/dispatch/retros"))).toBe(false);
  const ui = await $.ui.mount(BAND);
  expect(await text(ui, /Auth token refresh/)).toBeUndefined();
  await ui.unmount();
});

test("a memory row opens the reader beside the chat, a decision closes it, and Submit sends one answer for every memory", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);

  await band.press({ key: "retro-band:memory:t1:0" });
  expect(seen.opened).toEqual([{ id: "retro-memory", title: "Retro memory", focus: true, closeOnEscape: true }]);
  expect(await text(band, /▸ reading/)).toBeDefined();

  let reader = await $.ui.mount(READER);
  expect(await text(reader, /Auth token refresh · Memory 1 of 2/)).toBeDefined();
  expect((await reader.find({ type: "Markdown" }))?.text).toContain("npm run voice:fixtures");
  expect(await text(reader, /WRITES/)).toBeDefined();
  expect(await text(reader, /\.agents\/memory\/memory-one\.md/)).toBeDefined();
  // No editor on this machine: no button, and the reason is said.
  expect(await reader.find({ key: "retro-reader:editor" })).toBeUndefined();
  expect(await text(reader, /No editor found/)).toBeDefined();
  await reader.press({ key: "retro-reader:commit" });
  await reader.unmount();
  expect(seen.closed).toBeGreaterThan(0);
  expect(await text(band, /1 of 2 decided/)).toBeDefined();
  expect(await text(band, /▸ reading/)).toBeUndefined();

  // Submit waits until every memory is decided, and sends nothing before.
  await band.press({ key: "retro-band:submit" });
  await clock.settle();
  expect(seen.answers).toEqual([]);

  await band.press({ key: "retro-band:memory:t1:1" });
  reader = await $.ui.mount(READER);
  await reader.press({ key: "retro-reader:edit" });
  await reader.input({ plugin: "mission-controller", key: "retro-reader:field", text: "Build, then smoke." });
  await reader.unmount();
  expect(await text(band, /2 of 2 decided/)).toBeDefined();
  await band.press({ key: "retro-band:submit" });
  await clock.settle();
  expect(seen.answers).toEqual([{
    action: "answer_decisions", taskId: "retro-t1", reviewId: "rv1", revisionHash: "h1", sessionId: "s1", cwd: "/work/mission-control",
    answers: [{ decisionId: "memory-one", option: "add" }, { decisionId: "memory-two", text: "Build, then smoke." }],
  }]);
  await band.unmount();
});

/** Reads every memory of the review in the reader and decides it, so Submit is ready. */
async function decideAll($, band) {
  for (const [i, key] of ["commit", "skip"].entries()) {
    await band.press({ key: `retro-band:memory:t1:${i}` });
    const reader = await $.ui.mount(READER);
    await reader.press({ key: `retro-reader:${key}` });
    await reader.unmount();
  }
}

test("a review revised while it was read is refused: Submit is ready, the daemon is read again, and nothing is sent", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await decideAll($, band);
  expect(await text(band, /Submit 2 answers/)).toBeDefined();
  seen.current.retros[0].review.form.revisionHash = "h2";
  await band.press({ key: "retro-band:submit" });
  await clock.settle();
  expect(seen.answers).toEqual([]);
  expect(await text(band, /no longer waiting as you read it/)).toBeDefined();
  await band.unmount();
});

test("a review answered elsewhere while it was read is refused with the settled line, and nothing is sent", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await decideAll($, band);
  expect(await text(band, /Submit 2 answers/)).toBeDefined();
  // The dashboard answered it: the daemon lists no review for this retro any more.
  seen.current.retros = [retro("t1", { stage: "committing" }), offered()];
  await band.press({ key: "retro-band:submit" });
  await clock.settle();
  expect(seen.answers).toEqual([]);
  expect(await text(band, /Already answered elsewhere, or withdrawn: "Auth token refresh"\. Nothing was sent\./)).toBeDefined();
  await band.unmount();
});

test("a review that cannot be read again before the answer sends nothing", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await decideAll($, band);
  seen.bandDown = true;
  await band.press({ key: "retro-band:submit" });
  await clock.settle();
  expect(seen.answers).toEqual([]);
  expect(await text(band, /Could not read the review again, so nothing was sent/)).toBeDefined();
  await band.unmount();
});

test("a review the daemon settles between its read and the answer is refused the same way", async ($, on) => {
  const { clock, seen } = world(on);
  // The daemon's own words for a review settled under the caller (HOME_DISPATCH_ALREADY_SETTLED); the engine kit cannot import them.
  seen.answerReply = { status: 409, body: { error: "this review was already settled" } };
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await decideAll($, band);
  await band.press({ key: "retro-band:submit" });
  await clock.settle();
  expect(seen.answers.length).toBe(1);
  expect(await text(band, /Already answered elsewhere, or withdrawn: "Auth token refresh"\. Nothing was sent\./)).toBeDefined();
  await band.unmount();
});

test("Start retro on an offer asks the daemon to start it now", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await band.press({ key: "retro-band:tab:t2" });
  expect(await text(band, /Nova is live, so the retro is typed into its session/)).toBeDefined();
  await band.press({ key: "retro-band:start:t2" });
  await clock.settle();
  expect(seen.retros).toEqual([{ path: "/dispatch/tasks/t2/retro", body: { startNow: true } }]);
  expect(await text(band, /typed into Voice caption alignment's session/)).toBeDefined();
  await band.unmount();
});

test("a start the daemon refused after pasting the text offers no second start until the person says it was submitted", async ($, on) => {
  const { clock, seen } = world(on);
  seen.retroReply = { ok: false, pasted: true, message: "The retro text reached the worker's prompt box but was not submitted." };
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await band.press({ key: "retro-band:tab:t2" });
  await band.press({ key: "retro-band:start:t2" });
  await clock.settle();
  expect(await text(band, /reached the worker's prompt box/)).toBeDefined();
  expect(await band.find({ key: "retro-band:start:t2" })).toBeUndefined();
  expect(await band.find({ key: "retro-band:submitted:t2" })).toBeDefined();
  expect(seen.retros.length).toBe(1);
  // Pressing nothing starts nothing: the one start is all the daemon was asked.
  await band.press({ key: "retro-band:submitted:t2" });
  await clock.settle();
  expect(await band.find({ key: "retro-band:start:t2" })).toBeDefined();
  expect(seen.retros.length).toBe(1);
  await band.unmount();
});

test("the same guard holds on + Any task: a pasted task's row starts nothing and says why", async ($, on) => {
  const { clock, seen } = world(on);
  seen.current.others = [{ taskId: "t9", title: "Older finished task", worker: "Kite", repoRoot: "/work/mission-control", repoName: "mission-control", inThisRepo: true, changedAt: 1, unavailable: null }];
  seen.retroReply = { ok: false, pasted: true, message: "The retro text reached the worker's prompt box but was not submitted." };
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await band.press({ key: "retro-band:tab:+any" });
  await band.press({ key: "retro-band:any:t9" });
  await clock.settle();
  expect(seen.retros).toEqual([{ path: "/dispatch/tasks/t9/retro", body: { startNow: true } }]);
  expect(await text(band, /cannot be picked: its retro text sits unsent in its prompt box/)).toBeDefined();
  expect(await band.find({ key: "retro-band:submitted:t9" })).toBeDefined();
  await band.press({ key: "retro-band:any:t9" });
  await clock.settle();
  expect(seen.retros.length).toBe(1);
  await band.unmount();
});

// The keys a band borrows from the prompt (arrows and Enter, only while it is empty) and Esc on the focused band
// reach the mod through `ui.key` hooks, which the kit's `$` cannot raise. Their decisions are the pure
// `promptLends` and `ringKeyAction` in `retro-band-model.ts`, covered by `test/modv2-retro-band.test.ts`.

test("the banner's Retros button counts reviews waiting plus retros worth running, and shows and hides the band as the command does", async ($, on) => {
  const inbox = {
    items: [
      { taskId: "t1", title: "Auth token refresh", kind: "ship", state: "waiting", origin: "dashboard", changedAt: 2, canMessage: true, agent: "claude", runtime: "sdk",
        pending: { reviewId: "rv1", kind: "plan-decisions", question: "Retro", allowsText: false, dashboardOnly: true, decisions: 2, form: FORM, retroReview: true } },
      { taskId: "t2", title: "Voice", kind: "ship", state: "ready", origin: "dashboard", changedAt: 1, canMessage: true, agent: "claude", runtime: "sdk", retro: { reasons: ["steered"], because: ["you steered it"] } },
    ],
    needsYou: ["t1"], counts: { waiting: 1, blocked: 0, ready: 1, running: 0, queued: 0, shelved: 0, failed: 0 }, slots: { used: 0, ceiling: 4 }, dashboardOnly: 0,
  };
  const { clock } = world(on, { inbox });
  await start($, clock);
  const WIDE = { ...BAND, props: { ...BAND.props, bodyColumns: 140 } };
  const ui = await $.ui.mount(WIDE);
  expect((await ui.find({ key: "retros" }))?.props).toMatchObject({ label: "r Retros 2", hotkey: "r" });
  await ui.press({ key: "retros" });
  await clock.settle();
  expect(await text(ui, /Needs your review/)).toBeDefined();
  await ui.press({ key: "retros" });
  await clock.settle();
  expect(await text(ui, /Needs your review/)).toBeUndefined();
  await ui.unmount();

  // At 100 columns the row leaves Retros out first.
  const narrow = await $.ui.mount(BAND);
  expect(await narrow.find({ key: "retros" })).toBeUndefined();
  await narrow.unmount();
});

test("opening the retro band closes the workflow band, and opening the workflow band closes the retro band", async ($, on) => {
  const { clock } = world(on);
  const workflowBandEmpty = /No live bound sessions or workflow runs to show/;
  await start($, clock);
  const ui = await $.ui.mount(BAND);
  await $.command.run({ command: "mission-control-workflows", args: "" });
  await clock.settle();
  expect(await text(ui, workflowBandEmpty)).toBeDefined();
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  expect(await text(ui, /Needs your review/)).toBeDefined();
  expect(await text(ui, workflowBandEmpty)).toBeUndefined();
  await $.command.run({ command: "mission-control-workflows", args: "" });
  await clock.settle();
  expect(await text(ui, /Needs your review/)).toBeUndefined();
  expect(await text(ui, workflowBandEmpty)).toBeDefined();
  await ui.unmount();
});

test("with $EDITOR set, Open in the editor hands it the memory and the saved text becomes the rewrite", async ($, on) => {
  let written = "";
  const runs: string[][] = [];
  const { clock } = world(on, { env: { EDITOR: "nvim" }, fileText: () => written.replace("Run `npm run voice:fixtures` first.", "Always warm the fixture.") });
  on("process.hookEnv", () => ({ value: { CLAUDE_PLUGIN_DATA: "/data" } }));
  on("fs.write", (_, e) => ((written = String(e.content ?? e.data ?? e.text ?? "")), { value: { version: 1 } }));
  on("process.run", (_, e) => (runs.push([...e.argv]), { value: { exitCode: 0, stdout: "", stderr: "" } }));
  const removed: string[] = [];
  on("fs.remove", (_, e) => (removed.push(e.path), { value: undefined }));
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await band.press({ key: "retro-band:memory:t1:0" });
  const reader = await $.ui.mount(READER);
  expect((await reader.find({ key: "retro-reader:editor" }))?.text).toContain("Open in nvim");
  await reader.press({ key: "retro-reader:editor" });
  expect(runs[0][0]).toBe("nvim");
  expect(runs[0][1]).toBe("/data/retro-memory-s1-memory-one-1.md");
  expect(removed).toEqual(["/data/retro-memory-s1-memory-one-1.md"]);
  expect(written).toContain("Not written: everything below is for reading only");
  expect(await text(band, /1 of 2 decided/)).toBeDefined();
  await reader.unmount();
  await band.press({ key: "retro-band:memory:t1:0" });
  const again = await $.ui.mount(READER);
  expect(await text(again, /from nvim/)).toBeDefined();
  expect((await again.find({ type: "Markdown" }))?.text).toContain("Always warm the fixture.");
  await again.unmount();
  await band.unmount();
});

test("a saved editor file that cannot be read is kept, and its path is named", async ($, on) => {
  const { clock } = world(on, { env: { EDITOR: "nvim" }, fileText: () => { throw new Error("EIO"); } });
  on("process.hookEnv", () => ({ value: { CLAUDE_PLUGIN_DATA: "/data" } }));
  on("fs.write", () => ({ value: { version: 1 } }));
  on("process.run", () => ({ value: { exitCode: 0, stdout: "", stderr: "" } }));
  const removed: string[] = [];
  on("fs.remove", (_, e) => (removed.push(e.path), { value: undefined }));
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await band.press({ key: "retro-band:memory:t1:0" });
  const reader = await $.ui.mount(READER);
  await reader.press({ key: "retro-reader:editor" });
  expect(removed).toEqual([]);
  expect(await text(reader, /Could not read what you saved in nvim.*The file is kept at \/data\/retro-memory-s1-memory-one-\d+\.md/)).toBeDefined();
  expect(await text(reader, /Closed nvim without changes/)).toBeUndefined();
  await reader.unmount();
  await band.unmount();
});

test("a terminal that refuses to be lent stops the editor being offered and points at Edit here", async ($, on) => {
  const { clock } = world(on, { env: { EDITOR: "nvim" } });
  on("process.hookEnv", () => ({ value: { CLAUDE_PLUGIN_DATA: "/data" } }));
  on("fs.write", () => ({ value: { version: 1 } }));
  on("process.run", () => ({ deny: "this session has no terminal to lend" }));
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await band.press({ key: "retro-band:memory:t1:0" });
  const reader = await $.ui.mount(READER);
  await reader.press({ key: "retro-reader:editor" });
  await clock.settle();
  expect(await text(reader, /cannot take over this session's terminal, so memories read here\. Edit here instead/)).toBeDefined();
  expect(await reader.find({ key: "retro-reader:editor" })).toBeUndefined();
  expect(await reader.find({ key: "retro-reader:edit" })).toBeDefined();
  await reader.unmount();
  await band.unmount();
});

test("with no $VISUAL or $EDITOR, the first editor found on the PATH is offered, as ctrl+g does", async ($, on) => {
  const { clock } = world(on, { env: { PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin" } });
  on("fs.stat", (_, e) => {
    if (e.path === "/opt/homebrew/bin/nvim") return { value: { kind: "file", size: 1, mtimeMs: 0 } };
    throw new Error(`stat ${e.path} failed: ENOENT`);
  });
  await start($, clock);
  await $.command.run({ command: "mission-control-retros", args: "" });
  await clock.settle();
  const band = await $.ui.mount(BAND);
  await band.press({ key: "retro-band:memory:t1:0" });
  const reader = await $.ui.mount(READER);
  expect((await reader.find({ key: "retro-reader:editor" }))?.text).toContain("Open in nvim");
  await reader.unmount();
  await band.unmount();
});
