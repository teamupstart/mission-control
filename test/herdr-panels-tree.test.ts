import assert from "node:assert/strict";
import test from "node:test";

import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS } from "../src/server/herdr-panels/names.ts";
import { inboxItem, inboxOf, loadPanel, pendingQuestion } from "./helpers/herdr-panels-harness.ts";

/** The Status mod builds the tree; its helpers are the shipped JavaScript. */
const { helpers } = loadPanel(panelMods().find((m) => m.name === PANEL_MODS.status)!);
const DASHBOARD = "http://127.0.0.1:7317/";

const session = (over: Record<string, unknown> = {}) => ({ id: "s1", state: "working", runtime: "terminal", task: { id: "t1", kind: "code" }, terminals: [], ...over });

test("tasks are grouped by repository, most recently changed first, then no repository, then residents", () => {
  const inbox = inboxOf([
    inboxItem({ taskId: "old", changedAt: 1 }),
    inboxItem({ taskId: "new", changedAt: 9 }),
    inboxItem({ taskId: "b", repoRoot: "/w/b", repoName: "b" }),
    inboxItem({ taskId: "loose", repoRoot: null, repoName: null }),
    inboxItem({ taskId: "res", kind: "resident" }),
  ]);
  const tree = helpers.buildTree(inbox, [], null, DASHBOARD);
  assert.deepEqual(tree.groups.map((g: { name: string; tasks: Array<{ id: string }> }) => [g.name, g.tasks.map((t) => t.id)]), [
    ["a", ["new", "old"]], ["b", ["b"]], ["No repository", ["loose"]], ["Residents", ["res"]],
  ]);
  assert.equal(tree.dashboardUrl, DASHBOARD);
});

test("each task's label follows the daemon's state, and a running task idles only when every live session does", () => {
  const items = ["waiting", "blocked", "failed", "running", "ready", "queued", "shelved"].map((state, i) => inboxItem({ taskId: state, state, changedAt: 10 - i }));
  const tree = helpers.buildTree(inboxOf(items), [], null, DASHBOARD);
  const labels = tree.groups[0].tasks.map((t: { label: string; status: string }) => [t.label, t.status]);
  assert.deepEqual(labels, [
    ["Needs you", "blocked"], ["Blocked", "blocked"], ["Failed", "blocked"], ["Running", "working"],
    ["Ready", "done"], ["Backlog", "idle"], ["Backlog", "idle"],
  ]);
  const idle = helpers.buildTree(inboxOf([inboxItem()]), [session({ state: "idle" })], null, DASHBOARD);
  assert.equal(idle.groups[0].tasks[0].status, "idle");
  const run = helpers.buildTree(inboxOf([inboxItem({ run: { status: "running" } })]), [session({ state: "idle" })], null, DASHBOARD);
  assert.equal(run.groups[0].tasks[0].status, "working", "an open run is work even while the worker waits");
});

test("a task lists its live sessions, and a Herdr app pane is focused by the panel itself", () => {
  const sessions = [
    session({ id: "here", terminals: [{ kind: "multiplexer", backend: "herdr-app", paneId: "pane-7" }], gitBranch: "fix/x" }),
    session({ id: "tmux", terminals: [{ kind: "multiplexer", backend: "tmux", paneId: "%1" }] }),
    session({ id: "sdk", runtime: "sdk", state: "awaiting_input" }),
    session({ id: "gone", state: "exited" }),
    session({ id: "other", task: { id: "t9" } }),
  ];
  const tree = helpers.buildTree(inboxOf([inboxItem()]), sessions, null, DASHBOARD);
  const task = tree.groups[0].tasks[0];
  assert.equal(task.branch, "fix/x");
  assert.deepEqual(task.sessions.map((s: Record<string, unknown>) => [s.id, s.terminal, s.openable, s.status, s.line]), [
    ["here", "pane-7", true, "working", "working · terminal"],
    ["tmux", null, true, "working", "working · terminal"],
    ["sdk", null, false, "blocked", "waiting for input · Agent SDK"],
  ]);
});

test("Needs you is the inbox's own list in its own order, each with what it offers inline", () => {
  const items = [
    inboxItem({ taskId: "q", state: "waiting", changedAt: 5, pending: pendingQuestion() }),
    inboxItem({ taskId: "p", state: "waiting", pending: { kind: "plan", reviewId: "rv-p", revisionHash: "h1", link: "/?plan=p1&revision=1" } }),
    inboxItem({ taskId: "d", state: "waiting", pending: { kind: "plan-decisions", reviewId: "rv-d", dashboardOnly: true } }),
    inboxItem({ taskId: "b", state: "blocked", pr: { number: 12, checks: "failing" } }),
  ];
  const tree = helpers.buildTree(inboxOf(items, ["p", "q", "d", "b", "missing"]), [], null, DASHBOARD);
  assert.deepEqual(tree.needsYou.map((n: Record<string, unknown>) => [n.taskId, n.line, n.alert, n.revision]), [
    ["p", "waiting on you: approve plan", true, "h1"],
    ["q", "waiting on you: question", true, "rv1"],
    ["d", "waiting on you: plan decisions", true, "rv-d"],
    ["b", "PR #12 · CI failing", false, "blocked:100"],
  ]);
  assert.deepEqual(tree.needsYou[1].request, {
    reviewId: "rv1", kind: "question", question: "Which store?", options: ["Redis", "Postgres"], allowsText: true, revisionHash: null, summary: null, waitingSince: 5,
  });
  assert.equal(tree.needsYou[0].link, "/?plan=p1&revision=1");
  assert.equal(tree.needsYou[2].request.kind, "dashboard", "what only the dashboard settles is not answered inline");
});

test("a task row carries its kind, agent and model, its run's stages and rounds, and every pull request", () => {
  const item = inboxItem({
    agent: "claude", model: "opus", kind: "code",
    run: { runId: "run-7", slug: "ship", status: "running", step: 2, of: 15, stageIndex: 1, stages: [{ name: "Build", tone: "done" }, { name: "Review", tone: "active", steps: ["a"] }] },
    prs: [{ number: 3, url: "u", repoName: "a", state: "open", checks: "passing" }],
  });
  const task = helpers.buildTree(inboxOf([item]), [], null, DASHBOARD).groups[0].tasks[0];
  assert.match(task.line, / · opus$/);
  assert.equal(task.workflow, "ship");
  assert.equal(task.runId, "run-7", "the row can open its run's board");
  const unnamed = helpers.buildTree(inboxOf([inboxItem({ run: { slug: "ship", status: "running" } })]), [], null, DASHBOARD).groups[0].tasks[0];
  assert.equal(unnamed.runId, null, "a daemon that does not name the run gives no board to open");
  assert.deepEqual(task.rounds, { current: 2, total: 15 });
  assert.deepEqual(task.stages, [{ name: "Build", tone: "done", current: false, steps: [] }, { name: "Review", tone: "active", current: true, steps: ["a"] }]);
  assert.deepEqual(task.prs, [{ number: 3, url: "u", repo: "a", state: "open", checks: "passing" }]);

  const older = helpers.buildTree(inboxOf([inboxItem({ pr: { number: 4, url: "v", checks: "pending" } })]), [], null, DASHBOARD).groups[0].tasks[0];
  assert.deepEqual(older.prs, [{ number: 4, url: "v", repo: "a", state: null, checks: "pending" }], "an older daemon's single pull request still shows");
});

test("residents come from the roster in its own order, and no roster is none", () => {
  const roster = {
    profiles: [
      { id: "r2", name: "Nova", agent: "claude", status: "running", nextWakeAt: 5, runId: "run-9", mode: "loop" },
      { id: "r1", name: "Ada", agent: "codex", model: "m", status: "sleeping" },
    ],
  };
  assert.deepEqual(helpers.buildTree(inboxOf(), [], roster, DASHBOARD).residents, [
    { id: "r2", name: "Nova", agent: "claude", model: null, status: "running", nextWakeAt: 5, runId: "run-9", mode: "loop" },
    { id: "r1", name: "Ada", agent: "codex", model: "m", status: "sleeping", nextWakeAt: null, runId: null, mode: "on-call" },
  ]);
  assert.deepEqual(helpers.buildTree(inboxOf(), [], null, DASHBOARD).residents, []);
});
