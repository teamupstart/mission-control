import assert from "node:assert/strict";
import test from "node:test";

import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS, SHARED } from "../src/server/herdr-panels/names.ts";
import { failed, json, loadPanel, settle, treeOf, treeState, type ExecHandler, type LoadOptions, type Reply } from "./helpers/herdr-panels-harness.ts";

const sessions = panelMods().find((m) => m.name === PANEL_MODS.sessions)!;

const session = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, label: "worker", line: "", status: "working", open: false, openable: true, terminal: null, argv: ["mctl", "follow", id], ...over });
const task = (id: string, label: string, state: string, over: Record<string, unknown> = {}) =>
  ({
    id, title: `Task ${id}`, line: "Ship · Claude Code · Sonnet", afterWork: "No after-work", stages: [], label, status: "working", state,
    agent: "claude", costUsd: null, startedAt: null, branch: null, sessions: [], workflow: null, rounds: null, prs: [], ...over,
  });
const group = (name: string, root: string | null, tasks: unknown[]) => ({ kind: "repo", id: name, name, root, tasks });
const resident = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, name: `Resident ${id}`, agent: "codex", model: "GPT-5", status: "not-running", nextWakeAt: null, ...over });

async function open(groups: unknown[], options: { exec?: ExecHandler; execCommand?: LoadOptions["execCommand"]; cwd?: string | null; shared?: Map<string, unknown>; residents?: unknown[]; visible?: boolean } = {}) {
  const shared = options.shared ?? new Map<string, unknown>();
  if (!shared.has(SHARED.tree)) shared.set(SHARED.tree, treeState(treeOf([], groups, options.residents ?? [])));
  const p = loadPanel(sessions, { shared, cwd: options.cwd ?? null, exec: options.exec, execCommand: options.execCommand, visible: options.visible });
  await settle();
  p.render();
  return p;
}

const idsOf = (rows: Array<{ task: { id: string } }>) => rows.map((r) => r.task.id);

test("by state, a task is in Running or Backlog; a ready task is in no tab", () => {
  const { helpers } = loadPanel(sessions);
  const tabOf = (label: string, state: string) => helpers.tabOf(task("x", label, state));
  assert.equal(tabOf("Running", "running"), "running");
  assert.equal(tabOf("Backlog", "queued"), "backlog");
  assert.equal(tabOf("Backlog", "shelved"), "backlog");
  // What waits on the person is in flight, so it stays in Running with the mark.
  assert.equal(tabOf("Needs you", "waiting"), "running");
  assert.equal(tabOf("Blocked", "blocked"), "running");
  assert.equal(tabOf("Failed", "failed"), "running");
  assert.equal(tabOf("Ready", "ready"), null);
  assert.equal(helpers.needsYouMark(task("x", "Needs you", "waiting")), true);
  assert.equal(helpers.needsYouMark(task("x", "Failed", "failed")), true);
  assert.equal(helpers.needsYouMark(task("x", "Running", "running")), false);
});

test("bucketing keeps the tree's order inside a tab, puts the focused repository first and leaves residents and ready work out", () => {
  const { helpers } = loadPanel(sessions);
  const groups = [
    group("b", "/w/b", [task("b1", "Running", "running"), task("b2", "Backlog", "queued")]),
    group("a", "/w/a", [task("a1", "Running", "running"), task("a2", "Ready", "ready"), task("a3", "Failed", "failed")]),
    { kind: "residents", id: "residents", name: "Residents", root: null, tasks: [task("r1", "Running", "running")] },
  ];
  const by = (cwd: string | null) => Object.fromEntries(Object.entries(helpers.bucketTasks(groups, cwd) as Record<string, Array<{ task: { id: string } }>>).map(([id, rows]) => [id, idsOf(rows)]));
  assert.deepEqual(by("/w/a/src"), { running: ["a1", "a3", "b1"], backlog: ["b2"] });
  assert.deepEqual(by(null), { running: ["b1", "a1", "a3"], backlog: ["b2"] });
  assert.equal(helpers.bucketTasks(groups, null).running[0].repo, "b", "a row carries its repository's name");
});

test("a row's facts line names the repository, branch, how long it ran and what it cost", () => {
  const { helpers } = loadPanel(sessions);
  const now = 10_000_000_000;
  assert.equal(helpers.spanOf(20_000), "now");
  assert.equal(helpers.spanOf(5 * 60_000), "5m");
  assert.equal(helpers.spanOf(3 * 3_600_000), "3h");
  assert.equal(helpers.spanOf(2 * 86_400_000), "2d");
  const entry = (over: Record<string, unknown>) => ({ repo: "a", task: task("x", "Running", "running", over) });
  assert.equal(helpers.placeOf(entry({ branch: "feat/x", startedAt: now - 12 * 60_000, costUsd: 1.5 }), now), "a · feat/x · 12m · $1.50");
  assert.equal(helpers.placeOf(entry({ changedAt: now - 3 * 60_000 }), now), "a · 3m", "with no run time, the time since it changed");
  assert.equal(helpers.placeOf(entry({ costUsd: 0 }), now), "a", "no time and no cost adds nothing");
});

test("each harness has its Herdr icon, and one Herdr does not ship has none", () => {
  const { helpers } = loadPanel(sessions);
  assert.equal(helpers.iconOf("claude"), "icons/claude.svg");
  assert.equal(helpers.iconOf("codex"), "icons/codex.svg");
  assert.equal(helpers.iconOf("pi"), "icons/pi.svg");
  assert.equal(helpers.iconOf("gemini"), "icons/gemini.svg");
  assert.equal(helpers.iconOf("mystery"), "");
});

test("a click jumps to the Herdr terminal that runs the session, else asks the daemon to bring it forward, else the dashboard", () => {
  const { helpers } = loadPanel(sessions);
  assert.deepEqual(helpers.openTarget(task("x", "Running", "running", { sessions: [session("s1", { terminal: "t7" })] })), { kind: "focus", terminal: "t7" });
  assert.deepEqual(helpers.openTarget(task("x", "Running", "running", { sessions: [session("gone", { openable: false }), session("s2")] })), { kind: "daemon", session: "s2" });
  assert.deepEqual(helpers.openTarget(task("x", "Running", "running", { sessions: [session("gone", { openable: false })] })), { kind: "dashboard" });
  assert.deepEqual(helpers.openTarget(task("x", "Running", "running")), { kind: "dashboard" });
});

test("three tabs show their counts, open on Running, and a ready task is not drawn", async () => {
  const p = await open(
    [group("a", "/w/a", [task("a1", "Running", "running"), task("a2", "Running", "running"), task("a3", "Ready", "ready"), task("a4", "Backlog", "queued")])],
    { residents: [resident("r1")] },
  );
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("tab-")), ["tab-running", "tab-backlog", "tab-residents"]);
  const texts = p.texts();
  // The group headings carry counts of their own, so read the tab bar from its first label on.
  const bar = texts.slice(texts.indexOf("Running"));
  assert.deepEqual(bar.filter((t) => ["Running", "Backlog", "Residents", "2", "1"].includes(t)), ["Running", "2", "Backlog", "1", "Residents", "1"]);
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("task-")), ["task-a1", "task-a2"]);
  assert.equal(p.drawn.includes("task-a3"), false, "a ready task has no tab");
  assert.equal(p.drawn.includes("task-a4"), false, "Backlog is another tab");
});

test("choosing a tab shows its rows and is remembered", async () => {
  const shared = new Map<string, unknown>();
  const groups = [group("a", "/w/a", [task("a1", "Running", "running"), task("a4", "Backlog", "queued")])];
  const first = await open(groups, { shared, residents: [resident("r1"), resident("r2", { active: false, model: null })] });
  first.handlers.get("tab-backlog")!({}, first.cx);
  first.render();
  assert.deepEqual(first.drawn.filter((id) => id.startsWith("task-")), ["task-a4"]);
  first.handlers.get("tab-residents")!({}, first.cx);
  first.render();
  assert.deepEqual(first.drawn.filter((id) => id.startsWith("available-")), ["available-r1", "available-r2"]);
  assert.deepEqual(first.trace.filter(([name]) => name === "image").map(([, path]) => path), ["icons/codex.svg", "icons/codex.svg"]);

  const again = await open(groups, { shared, residents: [resident("r1")] });
  assert.equal(again.mod.tab, "residents");
  assert.equal(again.drawn.includes("task-a1"), false);
});

test("an empty tab says so", async () => {
  const p = await open([group("a", "/w/a", [task("a1", "Running", "running")])]);
  p.handlers.get("tab-backlog")!({}, p.cx);
  p.render();
  assert.ok(p.texts().includes("The backlog is empty."));
  p.handlers.get("tab-residents")!({}, p.cx);
  p.render();
  assert.ok(p.texts().includes("No residents."));
});

test("a row leads with its harness icon, then the title and facts, and marks a task that needs you", async () => {
  const stages = [{ name: "Lint", tone: "passed", current: false }, { name: "Review", tone: "running", current: true }];
  const p = await open([group("repo-a", "/w/a", [
    task("a1", "Needs you", "waiting", { stages, agent: "codex", branch: "feat/x", startedAt: Date.now() - 120_000 }),
    task("a2", "Running", "running"),
  ])]);
  const texts = p.texts();
  assert.deepEqual(texts.slice(texts.indexOf("Task a1"), texts.indexOf("Task a1") + 4), ["Task a1", "Needs you", "·", "repo-a · feat/x · 2m"]);
  assert.deepEqual(p.trace.filter(([name]) => name === "image").map(([, path]) => path), ["icons/claude.svg", "icons/codex.svg"], "in progress is listed above what needs you");
  assert.deepEqual(p.drawn.filter((id) => /^line-a1-\d+$/.test(id)), ["line-a1-0", "line-a1-1"], "a run that needs you shows its pipeline unfolded");
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("needs-")), ["needs-a1"], "only the task that waits carries the mark");
  assert.ok(p.drawn.includes("tab-needs"), "Running carries a dot while something waits on the person");
});

test("no dot on Running when nothing waits on the person", async () => {
  const p = await open([group("a", "/w/a", [task("a1", "Running", "running")])]);
  assert.equal(p.drawn.includes("tab-needs"), false);
});

test("clicking a row focuses its Herdr terminal; one in another terminal asks the daemon to focus it; one with neither opens the dashboard", async () => {
  const p = await open([group("a", "/w/a", [
    task("t-term", "Running", "running", { sessions: [session("s1", { terminal: "t7" })] }),
    task("t-open", "Running", "running", { sessions: [session("s2")] }),
    task("t-none", "Running", "running", { sessions: [session("s3", { openable: false })] }),
  ])], { exec: (argv) => (argv.path.endsWith("/focus") ? json({ ok: true }) : undefined) });
  p.handlers.get("task-t-term")!({}, p.cx);
  assert.deepEqual(p.ran, [["pane.focus", { terminal: "t7" }]]);
  p.handlers.get("task-t-open")!({}, p.cx);
  await settle();
  assert.deepEqual(p.requests, [{ url: "http://127.0.0.1:7317", path: "/api/sessions/s2/focus", method: "POST", tokenFile: null, body: {} }], "as the operator, with no token");
  p.handlers.get("task-t-none")!({}, p.cx);
  assert.deepEqual(p.execs.filter((argv) => argv[0] === "open"), [["open", "http://127.0.0.1:7317/"]]);
  assert.equal(p.ran.length, 1, "nothing else moves");
});

test("a session the daemon cannot open says so", async () => {
  const p = await open([group("a", "/w/a", [task("t", "Running", "running", { sessions: [session("s2")] })])], { exec: () => failed("other", "That session has ended.") });
  p.handlers.get("task-t")!({}, p.cx);
  await settle();
  assert.equal(p.notified[0]!.body, "That session has ended.");
});

test("the New task button opens the same dialog as the tab bar's command", async () => {
  const p = await open([]);
  p.handlers.get("new-task")!({}, p.cx);
  assert.deepEqual(p.overlays, [{ mod: "mission-control-new-task", kind: "dialog", width: 580 }]);
});

test("a daemon that cannot be read says what to do, and a missing daemon file asks for Setup", async () => {
  const down = await open([], { shared: new Map<string, unknown>([[SHARED.tree, { tree: null, error: { title: "Mission Control isn't running.", detail: "Open it." }, at: 1 }]]) });
  assert.ok(down.texts().includes("Mission Control isn't running."));
  assert.equal(down.drawn.some((id) => id.startsWith("task-") || id.startsWith("tab-")), false);

  const unset = loadPanel(sessions, { daemon: null });
  await settle();
  unset.render();
  assert.ok(unset.texts().includes("Mission Control isn't set up for this Herdr."));
});

const now = () => Date.now();

test("a working task spins, an idle one shows a ring, and one that needs you says so once, in its facts line", async () => {
  const { helpers } = loadPanel(sessions);
  assert.equal(helpers.liveMark(task("x", "Running", "running")), "working");
  assert.equal(helpers.liveMark(task("x", "Running", "running", { status: "idle" })), "idle");
  assert.equal(helpers.liveMark(task("x", "Failed", "failed")), null);
  assert.equal(helpers.liveMark(task("x", "Backlog", "queued")), null, "a queued task is neither working nor idle");
  assert.equal(helpers.attentionLabel(task("x", "Failed", "failed")), "Failed");
  assert.equal(helpers.attentionLabel(task("x", "Running", "running")), null);

  const p = await open([group("a", "/w/a", [task("w", "Running", "running"), task("i", "Running", "running", { status: "idle" }), task("f", "Failed", "failed")])]);
  assert.deepEqual(p.drawn.filter((id) => /^(working|idle|needs)-/.test(id)), ["working-w", "idle-i", "needs-f"]);
  const spun = p.trace.findIndex(([name, path]) => name === "svg" && path === ICON_DIR + "spinner.svg");
  assert.ok(spun >= 0 && p.trace.slice(spun).find(([name]) => name === "spin"), "the spinner turns natively");
  assert.ok(sessions.files?.["spinner.svg"]?.startsWith("<svg"), "the spinner ships beside the code");
  assert.ok(p.texts().includes("Failed"));
  assert.equal(p.drawn.some((id) => id.startsWith("state-")), false, "no outlined state pill on a task row");
});

test("Running lists work in progress above what needs you, each under its heading", async () => {
  const p = await open([group("a", "/w/a", [
    task("f1", "Failed", "failed"), task("w1", "Running", "running"), task("b1", "Blocked", "blocked"), task("i1", "Running", "running", { status: "idle" }),
  ])]);
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("segment-") || id.startsWith("row-")),
    ["segment-live", "row-w1", "row-i1", "segment-needs", "row-f1", "row-b1"]);
  assert.ok(p.texts().includes("In progress") && p.texts().includes("Needs you"));
  const calm = await open([group("a", "/w/a", [task("w1", "Running", "running")])]);
  assert.equal(calm.drawn.includes("segment-needs"), false, "an empty group has no heading");
});

test("residents split into those with a live run and those free to run, and a run says when it next wakes", () => {
  const { helpers } = loadPanel(sessions);
  const list = [
    resident("a", { status: "standing-by", nextWakeAt: now() + 12 * 60_000 }),
    resident("b"),
    resident("c", { status: "running" }),
    resident("d", { status: "paused" }),
  ];
  const segments = helpers.residentSegments(list);
  assert.deepEqual(segments.running.map((r: { id: string }) => r.id), ["a", "c", "d"]);
  assert.deepEqual(segments.available.map((r: { id: string }) => r.id), ["b"]);
  assert.match(helpers.residentFacts(list[0], now()), /^GPT-5 · next run in 1[12]m$/);
  assert.equal(helpers.residentFacts(list[2], now()), "GPT-5 · running now");
  assert.equal(helpers.residentFacts(list[3], now()), "GPT-5 · paused");
  assert.equal(helpers.residentFacts(list[1], now()), "GPT-5", "an available resident only names its model");
  assert.deepEqual(helpers.residentSegments(undefined), { running: [], available: [] });
});

test("the Residents tab draws the running ones with their pill and next run, above those available to run", async () => {
  const p = await open([], {
    residents: [resident("a", { status: "standing-by", nextWakeAt: now() + 5 * 60_000 }), resident("b", { agent: "claude", model: null })],
  });
  p.handlers.get("tab-residents")!({}, p.cx);
  p.render();
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("segment-")), ["segment-running", "segment-available"]);
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("resident-") || id.startsWith("available-")), ["resident-a", "available-b"]);
  assert.ok(p.texts().includes("idle"), "a resident waiting for its wake is idle");
  assert.ok(p.texts().some((text) => /^GPT-5 · next run in [45]m$/.test(text)));
  assert.ok(p.drawn.includes("run-b"));
  assert.equal(p.drawn.includes("run-a"), false, "a running resident has no Run");
});

test("Run launches a resident by its id on the dashboard's route, and says it started", async () => {
  const p = await open([], { residents: [resident("r-7", { name: "Tech Lead" })], exec: (argv) => (argv.path.endsWith("/launch") ? json({ state: "launched" }) : undefined) });
  p.handlers.get("tab-residents")!({}, p.cx);
  p.render();
  p.handlers.get("run-r-7")!({}, p.cx);
  await settle();
  assert.deepEqual(p.requests.map((request) => [request.method, request.path, request.tokenFile]), [["POST", "/api/residents/profiles/r-7/launch", null]]);
  assert.match(String(p.requests[0]!.body?.requestId), /^herdr-/, "the launch carries a request id the daemon keys retries by");
  assert.equal(p.notified[0]!.title, "Started Tech Lead");
});

test("a resident the daemon cannot start says why", async () => {
  const p = await open([], { residents: [resident("r-7", { name: "Tech Lead" })], exec: () => (failed("other", "that profile is archived")) });
  p.handlers.get("tab-residents")!({}, p.cx);
  p.render();
  p.handlers.get("run-r-7")!({}, p.cx);
  await settle();
  assert.equal(p.notified[0]!.title, "Couldn't start Tech Lead");
  assert.match(String(p.notified[0]!.body), /archived/);
});

test("New resident lists the residents free to run, launches one on a click, and Back returns to the tab", async () => {
  const p = await open([group("a", "/w/a", [task("a1", "Running", "running")])], {
    residents: [resident("r-1", { status: "running" }), resident("r-2", { name: "PR watcher" })],
    exec: (argv) => (argv.path.endsWith("/launch") ? json({ state: "launched" }) : undefined),
  });
  p.handlers.get("new-resident")!({}, p.cx);
  p.render();
  assert.ok(p.texts().includes("Launch a resident"));
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("available-")), ["available-r-2"], "one already running is not offered");
  assert.equal(p.drawn.some((id) => id.startsWith("tab-")), false, "the tab bar gives way to the list");

  p.handlers.get("run-r-2")!({}, p.cx);
  await settle();
  assert.deepEqual(p.requests.map((request) => request.path), ["/api/residents/profiles/r-2/launch"]);
  p.render();
  assert.ok(p.drawn.includes("task-a1"), "after a launch the panel is back on its tab");

  p.handlers.get("new-resident")!({}, p.cx);
  p.render();
  p.handlers.get("picker-back")!({}, p.cx);
  p.render();
  assert.ok(p.drawn.includes("task-a1"));
});

test("a looping resident offers the dashboard's loop controls, and an on-call one or an older daemon's none", () => {
  const { helpers } = loadPanel(sessions);
  const actions = (over: Record<string, unknown>) =>
    helpers.residentControls(resident("x", { mode: "loop", runId: "run-x", ...over })).map((c: { action: string }) => c.action);
  assert.deepEqual(actions({ status: "standing-by" }), ["pause", "run-now"]);
  assert.deepEqual(actions({ status: "paused" }), ["resume", "run-now"]);
  assert.deepEqual(actions({ status: "running" }), ["pause"], "mid-turn there is no next run to bring forward");
  assert.deepEqual(actions({ status: "not-running" }), []);
  assert.deepEqual(actions({ status: "standing-by", mode: "on-call" }), [], "a message wakes an on-call resident, not a loop");
  assert.deepEqual(actions({ status: "standing-by", runId: null }), [], "no run id, nothing to address");
});

test("Pause, Resume and Run now call the resident's run on the dashboard's routes", async () => {
  const p = await open([], {
    residents: [
      resident("a", { name: "Nova", status: "standing-by", mode: "loop", runId: "run-a", nextWakeAt: now() + 4 * 60_000 }),
      resident("b", { name: "Ada", status: "paused", mode: "loop", runId: "run-b" }),
    ],
    exec: (argv) => (argv.path.startsWith("/api/residents/runs/") ? json({ ok: true }) : undefined),
  });
  p.handlers.get("tab-residents")!({}, p.cx);
  p.render();
  assert.ok(p.texts().some((text) => /^GPT-5 · next run in [34]m$/.test(text)), "a standing-by resident says when it next runs");
  assert.deepEqual(p.drawn.filter((id) => /^(pause|resume|run-now)-/.test(id)), ["pause-a", "run-now-a", "resume-b", "run-now-b"]);
  p.handlers.get("pause-a")!({}, p.cx);
  p.handlers.get("run-now-b")!({}, p.cx);
  p.handlers.get("resume-b")!({}, p.cx);
  await settle();
  assert.deepEqual(p.requests.map((r) => [r.method, r.path, r.tokenFile]), [
    ["POST", "/api/residents/runs/run-a/pause", null],
    ["POST", "/api/residents/runs/run-b/run-now", null],
    ["POST", "/api/residents/runs/run-b/resume", null],
  ]);
  assert.deepEqual(p.notified.map((n) => n.title), ["Paused Nova", "Asked to run now: Ada", "Resumed Ada"]);
});

test("a loop control the daemon refuses says why", async () => {
  const p = await open([], {
    residents: [resident("a", { name: "Nova", status: "standing-by", mode: "loop", runId: "run-a" })],
    exec: () => failed("other", "No such resident."),
  });
  p.handlers.get("tab-residents")!({}, p.cx);
  p.render();
  p.handlers.get("pause-a")!({}, p.cx);
  await settle();
  assert.equal(p.notified[0]!.title, "Couldn't change Nova");
  assert.match(String(p.notified[0]!.body), /No such resident/);
});

test("rows are ruled apart, never above the first or below the last", async () => {
  const p = await open([group("a", "/w/a", [task("a1", "Running", "running"), task("a2", "Running", "running"), task("a3", "Running", "running")])]);
  const ids = p.drawn.filter((id) => id.startsWith("row-") || id.startsWith("rule-"));
  assert.deepEqual(ids, ["row-a1", "rule-live-1", "row-a2", "rule-live-2", "row-a3"]);
  const one = await open([group("a", "/w/a", [task("a1", "Running", "running")])]);
  assert.equal(one.drawn.some((id) => id.startsWith("rule-")), false);
});

test("the tabs sit above the list, and the two calls to action below it lead with their icons", async () => {
  const p = await open([group("a", "/w/a", [task("a1", "Running", "running")])]);
  assert.ok(p.drawn.indexOf("session-tabs") < p.drawn.indexOf("sessions-list"), "the tab bar is at the top");
  assert.ok(p.drawn.indexOf("sessions-list") < p.drawn.indexOf("new-resident"), "the buttons are at the panel's foot");
  const icons = p.trace.filter(([name]) => name === "svg").map(([, path]) => String(path));
  assert.deepEqual(icons.filter((path) => path.endsWith("user.svg") || path.endsWith("plus.svg")), [ICON_DIR + "user.svg", ICON_DIR + "plus.svg"]);
  for (const file of ["user.svg", "plus.svg"]) assert.ok(sessions.files?.[file]?.startsWith("<svg"), `${file} ships`);
});

// ---- Pull requests and the after-work pipeline

const pr = (number: number, state: string | null, over: Record<string, unknown> = {}) =>
  ({ number, url: `https://github.com/o/mc/pull/${number}`, repo: "mc", state, checks: null, ...over });
const step = (name: string, tone: string, label: string, reason: string | null = null) => ({ name, tone, label, reason });
const STAGES = [
  { name: "Lint", tone: "passed", current: false, steps: [step("npm run lint", "passed", "Passed")] },
  {
    name: "Review", tone: "running", current: true,
    steps: [step("Security reviewer", "running", "Running"), step("Design reviewer", "stopped", "Carried from round 1", "Passed in round 1, so it was not run again.")],
  },
  { name: "Ship", tone: "waiting", current: false, steps: [] },
];
const runTask = (id: string, label = "Running", state = "running", over: Record<string, unknown> = {}) =>
  task(id, label, state, { workflow: "no-mistakes", rounds: { current: 2, total: 3 }, stages: STAGES, ...over });
const ICON_DIR = `mods/${PANEL_MODS.sessions}/`;

test("a row lists each pull request with its state's mark, CI while open, and what became of the others", async () => {
  const p = await open([group("mc", "/w/mc", [task("a1", "Running", "running", {
    prs: [pr(12, "open", { checks: "passing" }), pr(3, "merged", { repo: "herdr" }), pr(4, "closed"), pr(5, null, { repo: "" })],
  })])]);
  const icons = p.trace.filter(([name, path]) => name === "svg" && String(path).startsWith(ICON_DIR + "pr-")).map(([, path]) => path);
  assert.deepEqual(icons, ["pr-open.svg", "pr-merged.svg", "pr-closed.svg", "pr-open.svg"].map((file) => ICON_DIR + file),
    "a state the daemon could not tell draws the open mark");
  const texts = p.texts();
  for (const text of ["mc #12", "checks passing", "herdr #3", "merged", "mc #4", "closed", "#5"]) assert.ok(texts.includes(text), text);
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("pr-")), ["pr-a1-0", "pr-a1-1", "pr-a1-2", "pr-a1-3"]);
});

test("every icon the Sessions mod draws ships beside its code", async () => {
  const p = await open([group("mc", "/w/mc", [runTask("a1", "Failed", "failed", { prs: [pr(1, "open"), pr(2, "merged"), pr(3, "closed")] })])]);
  const drawn = new Set(p.trace.filter(([name]) => name === "svg").map(([, path]) => String(path)));
  assert.ok(drawn.size > 0, "the row draws its icons");
  for (const path of drawn) {
    assert.ok(path.startsWith(ICON_DIR), path);
    assert.ok(sessions.files?.[path.slice(ICON_DIR.length)]?.startsWith("<svg"), `${path} is shipped`);
  }
});

test("a click on a pull request opens it in the browser and not the session; only a web link is opened", async () => {
  const p = await open([group("mc", "/w/mc", [task("a1", "Running", "running", {
    sessions: [session("s1", { terminal: "t7" })],
    prs: [pr(12, "open"), pr(13, "open", { url: "file:///etc/hosts" })],
  })])]);
  p.handlers.get("pr-a1-0")!({}, p.cx);
  p.handlers.get("pr-a1-1")!({}, p.cx);
  assert.deepEqual(p.execs.filter((argv) => argv[0] === "open"), [["open", "https://github.com/o/mc/pull/12"]]);
  assert.deepEqual(p.ran, [], "the session's terminal is not focused");
});

/** Answers gh pr view for each URL from `states` (a missing URL fails as gh does), and nothing else. */
function ghAnswers(states: Record<string, string>, asked: string[][]) {
  return async (file: string, args: string[]): Promise<Reply> => {
    if (file !== "gh") return { code: 7, stderr: "no daemon in this test" };
    asked.push(args);
    const state = states[args[2]!];
    return state ? { code: 0, stdout: JSON.stringify({ state }) } : { code: 1, stderr: "not found" };
  };
}

test("a pull request the daemon named with no state takes its state and colour from gh, asked once", async () => {
  const asked: string[][] = [];
  const url = "https://github.com/o/mc/pull/5";
  const p = await open([group("mc", "/w/mc", [task("a1", "Running", "running", { prs: [pr(5, null), pr(6, "open")] })])], {
    execCommand: ghAnswers({ [url]: "MERGED" }, asked),
  });
  assert.deepEqual(asked, [["pr", "view", url, "--json", "state"]], "only the pull request with no state is asked about");
  await settle();
  p.render();
  const icons = p.trace.filter(([name, path]) => name === "svg" && String(path).startsWith(ICON_DIR + "pr-")).map(([, path]) => path);
  assert.deepEqual(icons, [ICON_DIR + "pr-merged.svg", ICON_DIR + "pr-open.svg"]);
  assert.ok(p.trace.some(([name, arg]) => name === "text_color" && arg === "#a371f7"), "merged is GitHub's purple");
  assert.ok(p.trace.some(([name, arg]) => name === "text_color" && arg === "#3fb950"), "open is GitHub's green");
  assert.ok(p.texts().includes("merged"));
  p.render();
  p.tick();
  assert.equal(asked.length, 1, "a merged answer is final: neither a redraw nor the recheck asks again");
});

test("without an answer from gh the mark stays dim, and a hidden window's recheck asks nothing", async () => {
  const asked: string[][] = [];
  const p = await open([group("mc", "/w/mc", [task("a1", "Running", "running", { prs: [pr(5, null)] })])], { execCommand: ghAnswers({}, asked) });
  await settle();
  p.render();
  assert.equal(asked.length, 1);
  assert.ok(p.trace.some(([name, arg]) => name === "text_color" && arg === "#dim"));
  assert.deepEqual(p.trace.filter(([name, path]) => name === "svg" && String(path).startsWith(ICON_DIR + "pr-")).map(([, path]) => path), [ICON_DIR + "pr-open.svg"]);

  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60_000;
  try {
    p.setVisible(false);
    p.tick();
    assert.equal(asked.length, 1, "a hidden window's recheck asks nothing");
    p.setVisible(true);
    p.tick();
    assert.equal(asked.length, 2, "a shown window's recheck asks again once the answer is stale");
  } finally {
    Date.now = realNow;
  }
});

test("gh's answer is read in the daemon's words, and only an open or missing answer is asked again", () => {
  const { helpers } = loadPanel(sessions);
  assert.equal(helpers.ghPrState(JSON.stringify({ state: "OPEN" })), "open");
  assert.equal(helpers.ghPrState(JSON.stringify({ state: "CLOSED" })), "closed");
  assert.equal(helpers.ghPrState(JSON.stringify({ state: "DRAFT" })), null);
  assert.equal(helpers.ghPrState("not json"), null);
  const wait = helpers.PR_RECHECK_MS as number;
  assert.equal(helpers.prStateStale(undefined, 0), true);
  assert.equal(helpers.prStateStale({ state: "merged", at: 0 }, wait * 10), false);
  assert.equal(helpers.prStateStale({ state: "open", at: 0 }, wait - 1), false);
  assert.equal(helpers.prStateStale({ state: "open", at: 0 }, wait), true);
  assert.equal(helpers.prStateStale({ state: null, at: 0 }, wait), true);
});

test("a healthy run is one folded line; a click unfolds the tree, and the fold is remembered", async () => {
  const shared = new Map<string, unknown>();
  const p = await open([group("mc", "/w/mc", [runTask("a1")])], { shared });
  assert.ok(p.texts().includes("no-mistakes · Round 2 of 3 · Review (2/3)"));
  assert.equal(p.drawn.includes("pipeline-a1"), false);

  p.handlers.get("fold-a1")!({}, p.cx);
  p.render();
  assert.ok(p.drawn.includes("pipeline-a1"));

  shared.delete(SHARED.tree);
  const again = await open([group("mc", "/w/mc", [runTask("a1")])], { shared });
  assert.ok(again.drawn.includes("pipeline-a1"), "the panel remembers the fold");
});

test("a run that fails or needs you unfolds by itself, even where it was folded while healthy", () => {
  const { helpers } = loadPanel(sessions);
  const failing = runTask("a1", "Failed", "failed", { stages: [{ ...STAGES[0], tone: "failed" }] });
  const healthy = runTask("a1");
  assert.equal(helpers.isUnfolded({}, healthy), false);
  assert.equal(helpers.isUnfolded({}, failing), true);
  assert.equal(helpers.isUnfolded({ "a1:calm": false }, failing), true, "a fold made while healthy does not hide a failure");
  assert.equal(helpers.isUnfolded({ "a1:look": false }, failing), false, "the person can fold it again");
  assert.equal(helpers.isUnfolded({ "a1:calm": true }, healthy), true);
  assert.deepEqual(helpers.foldsFromStorage("not json"), {});
});

test("the folded line counts rounds as the dashboard does", () => {
  const { helpers } = loadPanel(sessions);
  assert.equal(helpers.roundOf(2, 3), "Round 2 of 3");
  assert.equal(helpers.roundOf(4, 3), "Round 4 of 4", "a granted round past the budget still reads as counted");
  assert.equal(helpers.roundOf(0, 3), "", "nothing before the first submission");
  const settled = [{ name: "A", tone: "passed", current: false }, { name: "B", tone: "stopped", current: false }];
  assert.equal(helpers.stageSummary(settled, null), "1/2 passed");
  assert.equal(helpers.pipelineSummary(task("x", "Running", "running", { stages: settled })), "1/2 passed");
});

test("the list numbers every stage and lists its parallel steps under it", () => {
  const { helpers } = loadPanel(sessions);
  const stages = helpers.pipelineStages(STAGES, 1) as Array<{ number: number; name: string; tone: string; current: boolean; last: boolean; steps: Array<{ name: string; tone: string; note: string }> }>;
  assert.deepEqual(stages.map((stage) => [stage.number, stage.name, stage.tone, stage.steps.map((s) => [s.name, s.tone, s.note])]), [
    [1, "Lint", "passed", [["npm run lint", "passed", ""]]],
    [2, "Review", "running", [["Security reviewer", "running", ""], ["Design reviewer", "stopped", "Carried from round 1"]]],
    [3, "Ship", "waiting", []],
  ]);
  assert.deepEqual(stages.filter((stage) => stage.current).map((stage) => stage.name), ["Review"]);
  assert.deepEqual(stages.map((stage) => stage.last), [false, false, true], "only the last stage has no line down to a next one");
});

test("a stage that is its one step is drawn once, with the step's note; an errored step says Error", () => {
  const { helpers } = loadPanel(sessions);
  const stages = helpers.pipelineStages([
    { name: "Intent judge", tone: "failed", steps: [{ name: "Intent judge", tone: "failed", label: "Changes requested" }] },
    { name: "Checks", tone: "failed", steps: [{ name: "unit tests", tone: "failed", label: "Failed", errored: true }, { name: "lint", tone: "passed", label: "Passed" }] },
  ], 0);
  assert.deepEqual(stages.map((stage: { name: string; note: string; step: number | null; steps: Array<{ name: string; note: string }> }) =>
    [stage.name, stage.note, stage.step, stage.steps.map((s) => [s.name, s.note])]), [
    ["Intent judge", "Changes requested", 0, []],
    ["Checks", "", null, [["unit tests", "Error"], ["lint", ""]]],
  ]);
});

test("each tone fills its circle in GitHub's colours: passed, failed and running solid, skipped dashed, waiting hollow", () => {
  const { helpers } = loadPanel(sessions);
  const dark = { background: "#0d1117", border: "#border", dim: "#dim" };
  const mark = (tone: string) => helpers.toneMark(dark, tone) as { fill: string | null; ring: string; skipped: boolean };
  assert.equal(mark("passed").fill, "#3fb950");
  assert.equal(mark("failed").fill, "#f85149");
  assert.equal(mark("running").fill, "#d29922");
  assert.equal(mark("stopped").fill, "#8b949e", "carried work is grey");
  assert.deepEqual([mark("skipped").fill, mark("skipped").ring, mark("skipped").skipped], [null, "#8b949e", true]);
  assert.deepEqual([mark("waiting").fill, mark("waiting").ring], [null, "#border"]);
  assert.equal(helpers.toneMark({ background: "#ffffff" }, "passed").fill, "#1a7f37", "a light theme takes GitHub's light-mode shades");
  assert.equal(helpers.isLightColor("#f6f8fa"), true);
  assert.equal(helpers.isLightColor("#0d1117"), false);
  assert.equal(helpers.isLightColor("not a colour"), false, "an unreadable background counts as dark");
});

test("the unfolded list draws a numbered circle per stage, a dot per step, and pulses running work natively", async () => {
  const p = await open([group("mc", "/w/mc", [runTask("a1", "Failed", "failed")])]);
  const texts = p.texts();
  for (const text of ["1", "2", "3", "Lint", "npm run lint", "Review", "Security reviewer", "Design reviewer", "Carried from round 1", "Ship"]) {
    assert.ok(texts.includes(text), text);
  }
  assert.deepEqual(p.drawn.filter((id) => /^line-a1-\d+-mark$/.test(id)), ["line-a1-0-mark", "line-a1-1-mark", "line-a1-2-mark"]);
  assert.deepEqual(p.drawn.filter((id) => /^line-a1-\d+-\d+-mark$/.test(id)), ["line-a1-0-0-mark", "line-a1-1-0-mark", "line-a1-1-1-mark"]);
  assert.ok(p.trace.some(([name]) => name === "rounded_full"));
  const pulses = p.trace.filter(([name]) => name === "loop");
  assert.equal(pulses.length, 2, "the running stage's circle and the running step's dot pulse");
  assert.equal(p.trace.some(([name, arg]) => name === "bg" && arg === "#3fb950"), true, "the passed stage is green");
  assert.equal(p.intervals.length, 1, "the only timer is the pull request recheck; nothing redraws the pulse");
});

test("Board opens the run's board as a pane right of the worker's terminal, and a second click focuses it", async () => {
  const shared = new Map<string, unknown>();
  const worker = { pane: "p-worker", terminal: "t7", tab: "tab-1", mod: undefined };
  const p = await open([group("mc", "/w/mc", [runTask("a1", "Running", "running", { runId: "run-9", sessions: [session("s1", { terminal: "t7" })] })])], { shared });
  p.setPanes([worker]);
  p.handlers.get("board-a1")!({}, p.cx);
  assert.deepEqual(p.ran, [["pane.split", {
    direction: "right",
    mod: PANEL_MODS.workflow,
    pane: "p-worker",
    props: { runId: "run-9", taskId: "a1", title: "Task a1", terminal: "t7", session: null },
  }]]);

  shared.set(SHARED.boards, { "run-9": "p-board" });
  p.setPanes([worker, { pane: "p-board", terminal: null, mod: PANEL_MODS.workflow, tab: "tab-1" }]);
  p.ran.length = 0;
  p.handlers.get("board-a1")!({}, p.cx);
  assert.deepEqual(p.ran, [["pane.focus", { pane: "p-board" }]]);

  p.setPanes([worker]);
  p.ran.length = 0;
  p.handlers.get("board-a1")!({}, p.cx);
  assert.equal(p.ran[0]![0], "pane.split", "a board pane that was closed is opened again");
});

test("a worker outside this app splits beside the focused pane, and a run the daemon does not name has no Board", async () => {
  const p = await open([group("mc", "/w/mc", [
    runTask("a1", "Running", "running", { runId: "run-1", sessions: [session("s1")] }),
    runTask("a2", "Running", "running", { runId: null }),
  ])]);
  p.handlers.get("board-a1")!({}, p.cx);
  assert.deepEqual(p.ran, [["pane.split", {
    direction: "right", mod: PANEL_MODS.workflow,
    props: { runId: "run-1", taskId: "a1", title: "Task a1", terminal: null, session: "s1" },
  }]]);
  assert.equal(p.drawn.includes("board-a2"), false);
});

test("the panel has no heading of its own, since the pane's title already names it", async () => {
  const p = await open([group("a", "/w/a", [task("a1", "Running", "running")])]);
  assert.equal(p.texts().includes("Sessions"), false);
  assert.ok(p.drawn.includes("new-task") && p.drawn.includes("new-resident"), "the buttons stay");
});
