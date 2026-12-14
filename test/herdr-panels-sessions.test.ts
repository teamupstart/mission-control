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
const resident = (id: string, over: Record<string, unknown> = {}) => ({ id, name: `Resident ${id}`, agent: "codex", model: "GPT-5", active: true, ...over });

async function open(groups: unknown[], options: { exec?: ExecHandler; cwd?: string | null; shared?: Map<string, unknown>; residents?: unknown[] } = {}) {
  const shared = options.shared ?? new Map<string, unknown>();
  shared.set(SHARED.daemon, "prod");
  if (!shared.has(SHARED.tree)) shared.set(SHARED.tree, { daemon: "prod", tree: treeOf([], groups, 1, options.residents ?? []), error: null, at: 1 });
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
  assert.deepEqual(first.drawn.filter((id) => id.startsWith("resident-")), ["resident-r1", "resident-r2"]);
  assert.ok(first.texts().includes("GPT-5 · loop on"));
  assert.ok(first.texts().includes("loop off"));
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
