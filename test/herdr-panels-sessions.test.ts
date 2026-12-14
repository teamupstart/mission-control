import assert from "node:assert/strict";
import test from "node:test";

import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS, SHARED } from "../src/server/herdr-panels/names.ts";
import { daemonsJson, failed, json, loadPanel, profile, settle, treeOf, type ExecHandler } from "./helpers/herdr-panels-harness.ts";

const sessions = panelMods().find((m) => m.name === PANEL_MODS.sessions)!;

const session = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, label: "worker", line: "", status: "working", open: false, openable: true, terminal: null, argv: ["mctl", "follow", id], ...over });
const task = (id: string, label: string, state: string, over: Record<string, unknown> = {}) =>
  ({
    id, title: `Task ${id}`, line: "Ship · Claude Code · Sonnet", afterWork: "No after-work", stages: [], label, status: "working", state,
    agent: "claude", costUsd: null, startedAt: null, branch: null, sessions: [], ...over,
  });
const group = (name: string, root: string | null, tasks: unknown[]) => ({ kind: "repo", id: name, name, root, tasks });
const resident = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, name: `Resident ${id}`, agent: "codex", model: "GPT-5", status: "not-running", nextWakeAt: null, ...over });

async function open(groups: unknown[], options: { exec?: ExecHandler; cwd?: string | null; shared?: Map<string, unknown>; residents?: unknown[]; canStartResidents?: boolean } = {}) {
  const shared = options.shared ?? new Map<string, unknown>();
  shared.set(SHARED.daemon, "prod");
  if (!shared.has(SHARED.tree)) shared.set(SHARED.tree, { daemon: "prod", tree: treeOf([], groups, 1, options.residents ?? [], options.canStartResidents ?? true), error: null, at: 1 });
  const p = loadPanel(sessions, { daemons: daemonsJson(profile("prod")), shared, cwd: options.cwd ?? null, exec: options.exec });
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

test("a click jumps to the Herdr terminal that runs the session, else asks mctl to open it, else the dashboard", () => {
  const { helpers } = loadPanel(sessions);
  assert.deepEqual(helpers.openTarget(task("x", "Running", "running", { sessions: [session("s1", { terminal: "t7" })] })), { kind: "focus", terminal: "t7" });
  assert.deepEqual(helpers.openTarget(task("x", "Running", "running", { sessions: [session("gone", { openable: false }), session("s2")] })), { kind: "open", session: "s2" });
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
  assert.deepEqual(texts.filter((t) => ["Running", "Backlog", "Residents", "2", "1"].includes(t)), ["Running", "2", "Backlog", "1", "Residents", "1"]);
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
  assert.deepEqual(texts.slice(texts.indexOf("Task a1"), texts.indexOf("Task a1") + 3), ["Task a1", "needs you", "repo-a · feat/x · 2m"]);
  assert.deepEqual(p.trace.filter(([name]) => name === "image").map(([, path]) => path), ["icons/codex.svg", "icons/claude.svg"]);
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("stage-")), ["stage-a1-0", "stage-a1-1"]);
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("needs-")), ["needs-a1"], "only the task that waits carries the mark");
  assert.ok(p.drawn.includes("tab-needs"), "Running carries a dot while something waits on the person");
});

test("no dot on Running when nothing waits on the person", async () => {
  const p = await open([group("a", "/w/a", [task("a1", "Running", "running")])]);
  assert.equal(p.drawn.includes("tab-needs"), false);
});

test("clicking a row focuses its Herdr terminal; one with only an argv goes through mctl herdr open; one with neither opens the dashboard", async () => {
  const p = await open([group("a", "/w/a", [
    task("t-term", "Running", "running", { sessions: [session("s1", { terminal: "t7" })] }),
    task("t-open", "Running", "running", { sessions: [session("s2")] }),
    task("t-none", "Running", "running", { sessions: [session("s3", { openable: false })] }),
  ])], { exec: (argv) => (argv.includes("open") ? json({ ok: true }) : undefined) });
  p.handlers.get("task-t-term")!({}, p.cx);
  assert.deepEqual(p.ran, [["pane.focus", { terminal: "t7" }]]);
  p.handlers.get("task-t-open")!({}, p.cx);
  await settle();
  assert.deepEqual(p.execs.filter((argv) => argv.includes("open") && argv[0] !== "open"), [["/bin/mctl-prod", "herdr", "open", "s2"]]);
  p.handlers.get("task-t-none")!({}, p.cx);
  assert.deepEqual(p.execs.filter((argv) => argv[0] === "open"), [["open", "http://127.0.0.1:7317/"]]);
  assert.equal(p.ran.length, 1, "nothing else moves");
});

test("a session mctl cannot open says so", async () => {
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

test("a daemon that cannot be read says which one and what to do; another daemon's tree is not shown", async () => {
  const down = await open([], { shared: new Map<string, unknown>([[SHARED.tree, { daemon: "prod", tree: null, error: { title: "Mission Control isn't running.", detail: "Open it." }, at: 1 }]]) });
  assert.ok(down.texts().includes("prod: Mission Control isn't running."));
  assert.equal(down.drawn.some((id) => id.startsWith("task-") || id.startsWith("tab-")), false);

  const other = await open([], { shared: new Map<string, unknown>([[SHARED.tree, { daemon: "dev", tree: treeOf([], [group("a", "/w/a", [task("a1", "Running", "running")])]), error: null, at: 1 }]]) });
  assert.equal(other.drawn.includes("task-a1"), false);

  const unset = loadPanel(sessions, { daemons: null });
  await settle();
  unset.render();
  assert.ok(unset.texts().includes("Mission Control isn't set up for this Herdr."));
});

const now = () => Date.now();

test("a task shows one pill: working or idle while it runs, and what needs you instead of those", async () => {
  const { helpers } = loadPanel(sessions);
  assert.deepEqual(helpers.pillOf(task("x", "Running", "running")), { text: "working", attention: false });
  assert.deepEqual(helpers.pillOf(task("x", "Running", "running", { status: "idle" })), { text: "idle", attention: false });
  assert.deepEqual(helpers.pillOf(task("x", "Failed", "failed")), { text: "failed", attention: true });
  assert.deepEqual(helpers.pillOf(task("x", "Needs you", "waiting")), { text: "needs you", attention: true });
  assert.equal(helpers.pillOf(task("x", "Backlog", "queued")), null, "a queued task is neither working nor idle");

  const p = await open([group("a", "/w/a", [task("w", "Running", "running"), task("i", "Running", "running", { status: "idle" }), task("f", "Failed", "failed")])]);
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("state-") || id.startsWith("needs-")), ["state-w", "state-i", "needs-f"]);
  assert.ok(p.texts().includes("working") && p.texts().includes("idle") && p.texts().includes("failed"));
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

test("Run launches a resident by its id through mctl resident start, and says it started", async () => {
  const p = await open([], { residents: [resident("r-7", { name: "Tech Lead" })], exec: (argv) => (argv.includes("start") ? json({ state: "launched" }) : undefined) });
  p.handlers.get("tab-residents")!({}, p.cx);
  p.render();
  p.handlers.get("run-r-7")!({}, p.cx);
  await settle();
  assert.deepEqual(p.execs.filter((argv) => argv.includes("start")), [["/bin/mctl-prod", "resident", "start", "r-7", "--json"]]);
  assert.equal(p.notified[0]!.title, "Started Tech Lead");
});

test("a resident mctl cannot start says why", async () => {
  const p = await open([], { residents: [resident("r-7", { name: "Tech Lead" })], exec: () => ({ code: 1, stdout: "", stderr: "mctl resident start: that profile is archived" }) });
  p.handlers.get("tab-residents")!({}, p.cx);
  p.render();
  p.handlers.get("run-r-7")!({}, p.cx);
  await settle();
  assert.equal(p.notified[0]!.title, "Couldn't start Tech Lead");
  assert.match(String(p.notified[0]!.body), /archived/);
});

test("on an older daemon Run asks to update Mission Control and does not call mctl", async () => {
  const p = await open([], { residents: [resident("r-7")], canStartResidents: false });
  p.handlers.get("tab-residents")!({}, p.cx);
  p.render();
  p.handlers.get("run-r-7")!({}, p.cx);
  await settle();
  assert.equal(p.execs.some((argv) => argv.includes("start")), false);
  assert.equal(p.notified[0]!.title, "Update Mission Control");
});

test("New resident lists the residents free to run, launches one on a click, and Back returns to the tab", async () => {
  const p = await open([group("a", "/w/a", [task("a1", "Running", "running")])], {
    residents: [resident("r-1", { status: "running" }), resident("r-2", { name: "PR watcher" })],
    exec: (argv) => (argv.includes("start") ? json({ state: "launched" }) : undefined),
  });
  p.handlers.get("new-resident")!({}, p.cx);
  p.render();
  assert.ok(p.texts().includes("Launch a resident"));
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("available-")), ["available-r-2"], "one already running is not offered");
  assert.equal(p.drawn.some((id) => id.startsWith("tab-")), false, "the tab bar gives way to the list");

  p.handlers.get("run-r-2")!({}, p.cx);
  await settle();
  assert.deepEqual(p.execs.filter((argv) => argv.includes("start")), [["/bin/mctl-prod", "resident", "start", "r-2", "--json"]]);
  p.render();
  assert.ok(p.drawn.includes("task-a1"), "after a launch the panel is back on its tab");

  p.handlers.get("new-resident")!({}, p.cx);
  p.render();
  p.handlers.get("picker-back")!({}, p.cx);
  p.render();
  assert.ok(p.drawn.includes("task-a1"));
});
