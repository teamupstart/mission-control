import assert from "node:assert/strict";
import test from "node:test";

import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS, SHARED } from "../src/server/herdr-panels/names.ts";
import { daemonsJson, failed, json, loadPanel, profile, settle, treeOf, type ExecHandler } from "./helpers/herdr-panels-harness.ts";

const sessions = panelMods().find((m) => m.name === PANEL_MODS.sessions)!;

const session = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, label: "worker", line: "", status: "working", open: false, openable: true, terminal: null, argv: ["mctl", "follow", id], ...over });
const task = (id: string, label: string, state: string, over: Record<string, unknown> = {}) =>
  ({ id, title: `Task ${id}`, line: "Ship · Claude Code · Sonnet", afterWork: "No after-work", stages: [], label, status: "working", state, sessions: [], ...over });
const group = (name: string, root: string | null, tasks: unknown[]) => ({ kind: "repo", id: name, name, root, tasks });

async function open(groups: unknown[], options: { exec?: ExecHandler; cwd?: string | null; shared?: Map<string, unknown> } = {}) {
  const shared = options.shared ?? new Map<string, unknown>();
  shared.set(SHARED.daemon, "prod");
  if (!shared.has(SHARED.tree)) shared.set(SHARED.tree, { daemon: "prod", tree: treeOf([], groups), error: null, at: 1 });
  const p = loadPanel(sessions, { daemons: daemonsJson(profile("prod")), shared, cwd: options.cwd ?? null, exec: options.exec });
  await settle();
  p.render();
  return p;
}

const idsOf = (rows: Array<{ task: { id: string } }>) => rows.map((r) => r.task.id);

test("tasks sit in Running, Ready, Backlog or Done by the daemon's label, and by state when the label waits on the person", () => {
  const { helpers } = loadPanel(sessions);
  const sectionOf = (label: string, state: string) => helpers.sectionOf(task("x", label, state));
  assert.equal(sectionOf("Running", "running"), "running");
  assert.equal(sectionOf("Idle", "running"), "ready", "a worker at its prompt is Ready");
  assert.equal(sectionOf("Idle", "ready"), "ready");
  assert.equal(sectionOf("Backlog", "queued"), "backlog");
  // What waits on the person stays where its state puts it, and carries the mark.
  assert.equal(sectionOf("Needs you", "waiting"), "running");
  assert.equal(sectionOf("Blocked", "blocked"), "running");
  assert.equal(sectionOf("Needs you", "ready"), "ready");
  assert.equal(sectionOf("Failed", "failed"), "done");
  assert.equal(sectionOf("Blocked", "shelved"), "done");
  assert.equal(helpers.needsYouMark(task("x", "Needs you", "waiting")), true);
  assert.equal(helpers.needsYouMark(task("x", "Failed", "failed")), true);
  assert.equal(helpers.needsYouMark(task("x", "Running", "running")), false);
});

test("bucketing keeps the tree's order inside a section and puts the focused repository first", () => {
  const { helpers } = loadPanel(sessions);
  const groups = [
    group("b", "/w/b", [task("b1", "Running", "running"), task("b2", "Backlog", "queued")]),
    group("a", "/w/a", [task("a1", "Running", "running"), task("a2", "Idle", "ready"), task("a3", "Failed", "failed")]),
  ];
  const by = (cwd: string | null) => Object.fromEntries(helpers.bucketTasks(groups, cwd).map((s: { id: string; rows: Array<{ task: { id: string } }> }) => [s.id, idsOf(s.rows)]));
  assert.deepEqual(by("/w/a/src"), { running: ["a1", "b1"], ready: ["a2"], backlog: ["b2"], done: ["a3"] });
  assert.deepEqual(by(null), { running: ["b1", "a1"], ready: ["a2"], backlog: ["b2"], done: ["a3"] });
  assert.deepEqual(helpers.bucketTasks([], null).map((s: { id: string }) => s.id), ["running", "ready", "backlog", "done"]);
  assert.equal(helpers.bucketTasks(groups, null)[0].rows[0].repo, "b", "a row carries its repository's name");
});

test("a row's place line names the repository, the branch and how long ago the task changed", () => {
  const { helpers } = loadPanel(sessions);
  const now = 10_000_000_000;
  assert.equal(helpers.ageOf(now - 20_000, now), "now");
  assert.equal(helpers.ageOf(now - 5 * 60_000, now), "5m");
  assert.equal(helpers.ageOf(now - 3 * 3_600_000, now), "3h");
  assert.equal(helpers.ageOf(now - 2 * 86_400_000, now), "2d");
  assert.equal(helpers.ageOf(now + 60_000, now), "now", "a clock a little ahead still reads now");
  assert.equal(helpers.ageOf(undefined, now), "", "an older daemon sends no time");
  const entry = (over: Record<string, unknown>) => ({ repo: "a", task: task("x", "Running", "running", over) });
  assert.equal(helpers.placeOf(entry({ branch: "feat/x", changedAt: now - 60_000 }), now), "a · feat/x · 1m");
  assert.equal(helpers.placeOf(entry({ branch: null }), now), "a");
});

test("a click jumps to the Herdr terminal that runs the session, else asks mctl to open it, else nothing", () => {
  const { helpers } = loadPanel(sessions);
  assert.deepEqual(helpers.openTarget(task("x", "Running", "running", { sessions: [session("s1", { terminal: "t7" })] })), { kind: "focus", terminal: "t7" });
  assert.deepEqual(helpers.openTarget(task("x", "Running", "running", { sessions: [session("gone", { openable: false }), session("s2")] })), { kind: "open", session: "s2" });
  assert.equal(helpers.openTarget(task("x", "Running", "running", { sessions: [session("gone", { openable: false })] })), null);
  assert.equal(helpers.openTarget(task("x", "Running", "running")), null);
});

test("sections are drawn in order with their counts, and Done starts folded", async () => {
  const p = await open([group("a", "/w/a", [task("a1", "Running", "running"), task("a2", "Running", "running"), task("a3", "Idle", "ready"), task("a4", "Failed", "failed")])]);
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("section-")), ["section-running", "section-ready", "section-backlog", "section-done"]);
  const texts = p.texts();
  assert.deepEqual(texts.filter((t) => ["Running", "Ready", "Backlog", "Done", "2", "1", "0"].includes(t)), ["Running", "2", "Ready", "1", "Backlog", "0", "Done", "1"]);
  assert.ok(p.drawn.includes("task-a1"));
  assert.equal(p.drawn.includes("task-a4"), false, "Done is folded");
  assert.ok(texts.includes("The backlog is empty."));

  p.handlers.get("section-done")!({}, p.cx);
  p.render();
  assert.ok(p.drawn.includes("task-a4"));
  p.handlers.get("section-running")!({}, p.cx);
  p.render();
  assert.equal(p.drawn.includes("task-a1"), false, "a section folds");
});

test("a row shows the task's title, repository, line, after-work and stages, and a mark when it needs you", async () => {
  const stages = [{ name: "Lint", tone: "passed", current: false }, { name: "Review", tone: "running", current: true }];
  const p = await open([group("repo-a", "/w/a", [
    task("a1", "Needs you", "waiting", { afterWork: "General Review · round 2 of 3", stages }),
    task("a2", "Running", "running"),
  ])]);
  const texts = p.texts();
  assert.deepEqual(texts.slice(texts.indexOf("Task a1"), texts.indexOf("Task a1") + 5), ["Task a1", "needs you", "repo-a", "Ship · Claude Code · Sonnet", "General Review · round 2 of 3"]);
  assert.ok(texts.includes("General Review · round 2 of 3"));
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("stage-")), ["stage-a1-0", "stage-a1-1"]);
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("needs-")), ["needs-a1"], "only the task that waits carries the mark");
});

test("clicking a row focuses its Herdr terminal; one with only an argv goes through mctl herdr open", async () => {
  const p = await open([group("a", "/w/a", [
    task("t-term", "Running", "running", { sessions: [session("s1", { terminal: "t7" })] }),
    task("t-open", "Running", "running", { sessions: [session("s2")] }),
    task("t-none", "Running", "running", { sessions: [session("s3", { openable: false })] }),
  ])], { exec: (argv) => (argv.includes("open") ? json({ ok: true }) : undefined) });
  assert.equal(p.handlers.has("task-t-none"), false, "a task with nothing to show takes no click");
  p.handlers.get("task-t-term")!({}, p.cx);
  assert.deepEqual(p.ran, [["pane.focus", { terminal: "t7" }]]);
  p.handlers.get("task-t-open")!({}, p.cx);
  await settle();
  assert.deepEqual(p.execs.filter((argv) => argv.includes("open")), [["/bin/mctl-prod", "herdr", "open", "s2"]]);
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
  assert.equal(down.drawn.some((id) => id.startsWith("task-")), false);

  const other = await open([], { shared: new Map<string, unknown>([[SHARED.tree, { daemon: "dev", tree: treeOf([], [group("a", "/w/a", [task("a1", "Running", "running")])]), error: null, at: 1 }]]) });
  assert.equal(other.drawn.includes("task-a1"), false);

  const unset = loadPanel(sessions, { daemons: null });
  await settle();
  unset.render();
  assert.ok(unset.texts().includes("Mission Control isn't set up for this Herdr."));
});

test("the folded sections are remembered", async () => {
  const shared = new Map<string, unknown>();
  const first = await open([group("a", "/w/a", [task("a1", "Running", "running")])], { shared });
  first.handlers.get("section-ready")!({}, first.cx);
  const again = await open([group("a", "/w/a", [task("a1", "Running", "running")])], { shared });
  assert.deepEqual([...again.mod.folded].sort(), ["done", "ready"]);
});
