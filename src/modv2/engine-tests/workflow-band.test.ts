// @ts-nocheck
// Not part of the repository's type check, as with the other engine tests: the kit it imports
// (`claude-code/testing`) is the engine's own. `npm run test:modv2` copies this beside the bundle.
//
// The workflow band as the engine runs it: `/mission-control-workflows` opens it only with Headless mode on,
// as the registration answer says; open, it draws the daemon's runs and stages above the prompt, and a
// stage row pressed opens that stage. The layout and the wording are covered by
// `test/modv2-workflow-band.test.ts`, the daemon's walk by `test/home-dispatch-workflow-band.test.ts`.
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const DAEMON = "http://127.0.0.1:7317";
const REGISTRATION = {
  sessionId: "s1", repoRoot: "/work/mission-control", created: true, offerLauncher: false, launcherMenu: true,
  counts: { running: 0, waiting: 0 }, daemonVersion: "0.0.0", minModApi: 1, dashboardUrl: DAEMON,
};
const PR = "https://github.com/teamupstart/mission-control/pull/2465";
const RUNS = {
  runs: [{ id: "run-1", status: "running", workflowName: "No-Mistakes Review", sessionName: "Mod run gate", repoRoot: "/work/mission-control", inThisRepo: true, round: 2, maxRepairRounds: 15, updatedAt: 1 }],
};
const VIEW = {
  runId: "run-1", rounds: [1, 2], round: { number: 2, inspectorOnly: false }, current: 0, pullRequest: { number: 2465, url: PR },
  stages: [
    { name: "Stage 1", tone: "running", opensPullRequest: false, members: [{ name: "Command · test", kind: "check", tone: "running" }],
      rows: [{ key: "n1", tone: "running", title: "$ npm test", meta: "Running · 12s", note: "Command · test", tail: ["# tests 811"] }] },
    { name: "Open pull request", tone: "waiting", opensPullRequest: true, members: [{ name: "Open pull request", kind: "action", tone: "waiting" }],
      rows: [{ key: "n2", tone: "waiting", title: "Open pull request", meta: "Not started", note: null, tail: [] }] },
  ],
};
const BAND = { plugin: "mission-controller", surface: "terminal", component: "AbovePrompt", props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 30, bodyColumns: 100, scroll: { offset: 0, bodyRows: 30 }, view: {} } } as const;

function world(on: On, registration: typeof REGISTRATION | null = REGISTRATION, list = () => RUNS) {
  const clock = mock.clock(on);
  mock.store(on);
  mock.env(on, { MISSION_API_TOKEN: "test-token", HOME: "/home/test" });
  const seen = { paths: [] as string[] };
  on("ui.log", () => ({ value: undefined }));
  on("ui.toast", () => ({ value: undefined }));
  on("command.register", (_, e) => ({ value: { command: e.name } }));
  on("tool.register", (_, e) => ({ value: { tool: `mcp__mission-controller__${e.name}` } }));
  on("session.id", () => ({ value: "s1" }));
  on("session.turns", () => ({ value: 1 }));
  on("ui.panes", () => ({ value: [] }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("prompt.read", () => ({ value: { text: "", cursor: 0 } }));
  on("fs.read", () => ({ value: "{}" }));
  on("http.fetch", async (_, e) => {
    const path = e.url.slice(DAEMON.length);
    seen.paths.push(path);
    const ok = (body: unknown) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } });
    // Headless mode off: the whole `/dispatch` group answers 404 with the flag's name.
    if (registration === null) return { value: { status: 404, ok: false, headers: {}, text: JSON.stringify({ error: "This feature is disabled.", feature: "headless-mode" }) } };
    if (path.startsWith("/dispatch/sessions")) return ok(registration);
    if (path.startsWith("/dispatch/workflow-runs/")) return ok(VIEW);
    if (path.startsWith("/dispatch/workflow-runs")) return ok(list());
    return ok({ residents: [] });
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  return { clock, seen };
}

async function start($, clock) {
  await $.session.start({ cwd: "/work/mission-control", surface: "terminal", isInteractive: true });
  await clock.settle();
}

test("the command opens the band on the daemon's runs: the chosen run, Round 2 of 16, its stages and the pull request's link", async ($, on) => {
  const { clock, seen } = world(on);
  await start($, clock);
  const opened = await $.command.run({ command: "mission-control-workflows", args: "" });
  expect(opened.text).toMatch(/Workflow band open/);
  await clock.settle();
  expect(seen.paths.some((path) => path.startsWith("/dispatch/workflow-runs?"))).toBe(true);
  expect(seen.paths).toContain("/dispatch/workflow-runs/run-1?session=s1");

  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /Mod run gate/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /^Round 2$/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /of 16/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /\$ npm test/ })).toBeDefined();
  // The banner above draws the dashboard's link too.
  expect((await ui.findAll({ type: "Link" })).map((link) => link.props.href)).toContain(PR);

  await ui.press({ key: "workflow-band:stage:1" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /PR #2465/ })).toBeDefined();
  await ui.unmount();

  const closed = await $.command.run({ command: "mission-control-workflows", args: "" });
  expect(closed.text).toMatch(/closed/);
  const after = await $.ui.mount(BAND);
  expect(await after.find({ type: "Text", text: /Mod run gate/ })).toBeUndefined();
  await after.unmount();
});

test("with Headless mode off the command says so and opens nothing", async ($, on) => {
  const { clock, seen } = world(on, null);
  await start($, clock);
  const answer = await $.command.run({ command: "mission-control-workflows", args: "" });
  expect(answer.text).toMatch(/part of Headless mode/);
  expect(seen.paths.some((path) => path.startsWith("/dispatch/workflow-runs"))).toBe(false);
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /Mod run gate/ })).toBeUndefined();
  await ui.unmount();
});

test("the mod draws an armed session before its first run and polls the same session through a completed run", async ($, on) => {
  const deduplicatedHistory = [{ ...RUNS.runs[0], id: "shipped", sessionName: "Shipped", status: "completed" }];
  const sessionGoneRuns = [{ ...RUNS.runs[0], id: "gone", sessionName: "Gone" }];
  let newest = null;
  const { clock, seen } = world(on, REGISTRATION, () => ({
    runs: [],
    liveSessions: [{ id: "s1", sessionName: "Fixing", workflowName: "Review", repoRoot: null, state: "working", tone: "running", run: newest }],
    sessionGoneRuns,
    history: newest ? [newest] : deduplicatedHistory,
    deduplicatedHistory,
  }));
  await start($, clock);
  await $.command.run({ command: "mission-control-workflows", args: "" });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  expect(await ui.find({ type: "Text", text: /live sessions/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /● Fixing/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /No workflow run yet/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /│ history/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /✓ Shipped/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /⊘ Gone/ })).toBeDefined();
  expect(seen.paths.filter((path) => path.startsWith("/dispatch/workflow-runs/"))).toEqual([]);

  newest = { ...RUNS.runs[0], status: "completed" };
  await clock.advance(3_000);
  await clock.settle();
  expect(seen.paths).toContain("/dispatch/workflow-runs/run-1?session=s1");
  expect(await ui.find({ type: "Text", text: /● Fixing/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /working · run completed/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /✓ Shipped/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /✓ Mod run gate/ })).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /^Round 2$/ })).toBeDefined();
  await ui.unmount();
});

test("polling keeps the chosen run and stage when its session exits", async ($, on) => {
  const run = RUNS.runs[0];
  const other = { id: "other", sessionName: "Other session", workflowName: "Review", repoRoot: null, state: "idle", tone: "waiting", run: null };
  let exited = false;
  const { clock, seen } = world(on, REGISTRATION, () => exited ? {
    runs: [],
    liveSessions: [other],
    sessionGoneRuns: [{ ...run, status: "blocked" }],
  } : {
    runs: [run],
    liveSessions: [{ ...other, id: "s1", sessionName: "Fixing", state: "working", tone: "running", run }, other],
  });
  await start($, clock);
  await $.command.run({ command: "mission-control-workflows", args: "" });
  await clock.settle();
  const ui = await $.ui.mount(BAND);
  await ui.press({ key: "workflow-band:stage:1" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /PR #2465/ })).toBeDefined();

  exited = true;
  seen.paths.length = 0;
  await clock.advance(3_000);
  await clock.settle();
  expect(seen.paths).toContain("/dispatch/workflow-runs/run-1?session=s1");
  expect(await ui.find({ type: "Text", text: /blocked · session gone/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /PR #2465/ })).toBeDefined();
  await ui.unmount();
});

test("a 10-cell strip draws a named selected chip between compact arrows", { timeoutMs: 15_000 }, async ($, on) => {
  const selected = RUNS.runs[0];
  let runs = [selected];
  const { clock } = world(on, REGISTRATION, () => ({ runs }));
  await start($, clock);
  await $.command.run({ command: "mission-control-workflows", args: "" });
  await clock.settle();
  runs = Array.from({ length: 10 }, (_, i) => i === 5 ? selected : { ...selected, id: `other-${i}`, sessionName: `Other ${i}` });
  await clock.advance(3_000);
  await clock.settle();
  const ui = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 12 } });
  const text = (await ui.findAll({ type: "Text" })).map((element) => element.text);
  const chip = text.indexOf(" ● M… ");
  expect(chip).toBeGreaterThan(0);
  expect(text.slice(chip - 1, chip + 2)).toEqual(["←", " ● M… ", "→"]);
  await ui.unmount();
});

test("the banner's Workflows button shows and hides the band as the command does, and gives way on a narrow terminal", async ($, on) => {
  const { clock } = world(on);
  await start($, clock);
  const WIDE = { ...BAND, props: { ...BAND.props, bodyColumns: 120 } };
  const ui = await $.ui.mount(WIDE);
  expect((await ui.find({ key: "workflows" }))?.props).toMatchObject({ label: "w Workflows", hotkey: "w" });
  // The launcher and Answer keep their own hotkeys beside it.
  expect((await ui.find({ key: "launcher-toggle" }))?.props.hotkey).toBe("l");

  await ui.press({ key: "workflows" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Mod run gate/ })).toBeDefined();

  await ui.press({ key: "workflows" });
  await clock.settle();
  expect(await ui.find({ type: "Text", text: /Mod run gate/ })).toBeUndefined();
  await ui.unmount();

  // At 100 columns the row keeps the launcher whole and leaves Workflows out first.
  const narrow = await $.ui.mount(BAND);
  expect(await narrow.find({ key: "workflows" })).toBeUndefined();
  await narrow.unmount();
});
