// `mctl herdr` against a Mission Control that predates `/dispatch/herdr`: the panels still get a
// tree and a request's text from the inbox, and the rest says plainly that it needs a newer daemon.
import assert from "node:assert/strict";
import test from "node:test";

import { runCli } from "../src/cli/index.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { LEGACY_NEEDS_NEWER_DAEMON } from "../src/cli/herdr-legacy.ts";
import { ladderDetail } from "./helpers/workflow-ladder.ts";
import { HerdrCliFailureSchema, HerdrTreeSchema } from "../src/shared/herdr-tree.ts";

const WAITING_ITEM = {
  taskId: "task-1",
  title: "Fix the login",
  kind: "ship",
  state: "waiting",
  origin: "dashboard",
  changedAt: 1,
  canMessage: false,
  agent: "claude",
  runtime: null,
  pending: {
    reviewId: "rev-1",
    kind: "question",
    question: "Which branch?",
    options: ["main", "release"],
    allowsText: true,
    dashboardOnly: false,
  },
};

const INBOX = {
  items: [WAITING_ITEM],
  needsYou: ["task-1"],
  counts: { waiting: 1, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 },
  slots: { used: 1, ceiling: 20 },
  dashboardOnly: 0,
};

const PROFILE = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, archivedAt: null, settings: { execution: { agent: "codex", model: "GPT-5" }, loop: { enabled: true } }, ...over,
});
const PROFILES = [PROFILE("r2", "Zed"), PROFILE("r1", "Alpha", { settings: { execution: { agent: "claude", model: null }, loop: { enabled: false } } }), PROFILE("r3", "Old", { archivedAt: 5 })];

/** An older daemon: the router's own plain-text 404 for every `/dispatch/herdr` route. */
function olderDaemon(inbox: unknown = INBOX, foreman: unknown = { enabled: true, running: false }, unknownRoute: Response = new Response("404 Not Found", { status: 404 }), roster: unknown = null) {
  const out: string[] = [];
  const err: string[] = [];
  const urls: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    env: { MISSION_API_TOKEN: "t", MISSION_PORT: "7999" },
    cwd: "/",
    stdinIsTty: false,
    fetch: async (url) => {
      urls.push(url);
      const path = new URL(url).pathname;
      if (path === "/dispatch/inbox") return new Response(JSON.stringify(inbox), { status: 200 });
      if (path === "/dispatch/residents/profiles" && roster !== null) return new Response(JSON.stringify(roster), { status: 200 });
      if (path === "/api/residents/profiles") return new Response(JSON.stringify(PROFILES), { status: 200 });
      if (path === "/api/foreman/status") return new Response(JSON.stringify(foreman), { status: 200 });
      return unknownRoute.clone();
    },
  };
  return { io, out, err, urls };
}

test("tree is composed from the inbox, with every request left to the dashboard", async () => {
  const run = olderDaemon();
  assert.equal(await runCli(["herdr", "tree"], run.io), 0);
  const tree = HerdrTreeSchema.parse(JSON.parse(run.out.join("")));
  assert.equal(tree.dashboardUrl, "http://127.0.0.1:7999/");
  assert.equal(tree.needsYou.length, 1);
  assert.equal(tree.needsYou[0]!.request?.kind, "dashboard", "no board route to answer it inline");
});

test("the tree's counter is the same across two runs while nothing changes, and moves when the inbox does", async () => {
  const seqOf = async (inbox: unknown) => {
    const run = olderDaemon(inbox);
    await runCli(["herdr", "tree"], run.io);
    return HerdrTreeSchema.parse(JSON.parse(run.out.join(""))).seq;
  };
  const first = await seqOf(INBOX);
  assert.equal(await seqOf(INBOX), first);
  assert.notEqual(await seqOf({ ...INBOX, items: [{ ...WAITING_ITEM, title: "Another" }] }), first);
});

test("a tree read at the current counter waits, then answers when the wait runs out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = olderDaemon();
  await runCli(["herdr", "tree"], run.io);
  const seq = HerdrTreeSchema.parse(JSON.parse(run.out.join(""))).seq;

  const waiting = olderDaemon();
  const done = runCli(["herdr", "tree", "--since", String(seq)], waiting.io);
  for (let i = 0; i < 40 && waiting.out.length === 0; i++) {
    await Promise.resolve();
    t.mock.timers.tick(2_000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(await done, 0);
  assert.ok(waiting.urls.filter((url) => url.includes("/dispatch/inbox")).length > 1, "it looked again before giving up");
});

test("request shows the pending question and its options from the inbox", async () => {
  const run = olderDaemon();
  assert.equal(await runCli(["herdr", "request", "rev-1", "--json"], run.io), 0);
  const body = JSON.parse(run.out.join("")) as { title: string; text: string };
  assert.equal(body.title, "Fix the login");
  assert.match(body.text, /Which branch\?/);
  assert.match(body.text, /- release/);

  const missing = olderDaemon();
  assert.equal(await runCli(["herdr", "request", "nope", "--json"], missing.io), 1);
});

test("what an older daemon cannot do says so, in a reason the panels show", async () => {
  const run = olderDaemon();
  assert.equal(await runCli(["herdr", "options", "--cwd", "/repo", "--kind", "ship"], run.io), 1);
  assert.equal(HerdrCliFailureSchema.parse(JSON.parse(run.out.join(""))).reason, "other");
  assert.match(run.err.join(""), new RegExp(LEGACY_NEEDS_NEWER_DAEMON.slice(0, 30)));
});

test("a real 'no such request' from a current daemon is not mistaken for an older daemon", async () => {
  const run = olderDaemon();
  run.io.fetch = async () => new Response(JSON.stringify({ error: "no such request rev-9" }), { status: 404 });
  assert.equal(await runCli(["herdr", "request", "rev-9", "--json"], run.io), 1);
  assert.match(run.err.join(""), /no such request rev-9/);
});

test("mctl status --json carries Foreman from its own route when the inbox does not", async () => {
  const run = olderDaemon({ ...INBOX, global: { running: 3, waiting: 1, blocked: 0, queued: 0, ready: 2, slots: { used: 1, ceiling: 20 } } });
  assert.equal(await runCli(["status", "--json"], run.io), 0);
  assert.deepEqual((JSON.parse(run.out.join("")) as { foreman: unknown }).foreman, { enabled: true, running: false });
});

test("a daemon that serves its dashboard page for an unknown route is an older daemon too", async () => {
  const page = new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } });
  const run = olderDaemon(INBOX, undefined, page);
  assert.equal(await runCli(["herdr", "tree"], run.io), 0);
  assert.equal(HerdrTreeSchema.parse(JSON.parse(run.out.join(""))).needsYou.length, 1);
});

test("the tree lists the resident workers from the profiles route, by name, without archived ones", async () => {
  const run = olderDaemon();
  assert.equal(await runCli(["herdr", "tree"], run.io), 0);
  const tree = HerdrTreeSchema.parse(JSON.parse(run.out.join("")));
  assert.deepEqual(tree.residents, [
    { id: "r1", name: "Alpha", agent: "claude", model: null, status: "not-running", nextWakeAt: null },
    { id: "r2", name: "Zed", agent: "codex", model: "GPT-5", status: "not-running", nextWakeAt: null },
  ]);
  assert.equal(tree.canStartResidents, false, "an older daemon has no `mctl resident start` to call");
  assert.equal(tree.groups[0]!.tasks[0]!.agent, "claude", "a task carries its harness for the row's icon");
});

test("a daemon with the resident roster shows each resident's live status and next run, and can launch them", async () => {
  const entry = (id: string, name: string, status: string, nextWakeAt: number | null) =>
    ({ id, name, builtIn: false, revision: 1, mode: "loop", agent: "claude", model: "Sonnet", repository: null, allowsSessionControl: false, status, nextWakeAt, runId: null, taskId: null });
  const roster = { profiles: [entry("r1", "Tech Lead", "standing-by", 1_900_000_000_000), entry("r2", "PR watcher", "not-running", null)] };
  const run = olderDaemon(INBOX, undefined, undefined, roster);
  assert.equal(await runCli(["herdr", "tree"], run.io), 0);
  const tree = HerdrTreeSchema.parse(JSON.parse(run.out.join("")));
  assert.deepEqual(tree.residents.map((r) => [r.name, r.status, r.nextWakeAt]), [["Tech Lead", "standing-by", 1_900_000_000_000], ["PR watcher", "not-running", null]]);
  assert.equal(tree.canStartResidents, true, "mctl resident start works on a daemon that serves the roster");
});

const FINISHED_RUN = {
  workflowId: "wf-1", slug: "no-mistakes-review-high-rigor", version: 24, status: "completed", phase: "complete",
  step: 1, of: 15, checks: [], blockedReason: null, reviewers: [],
};
const RUNNING_ITEM = { ...WAITING_ITEM, pending: undefined, state: "running", run: FINISHED_RUN };
const INBOX_WITH_RUN = { ...INBOX, items: [RUNNING_ITEM], needsYou: [], counts: { ...INBOX.counts, waiting: 0, running: 1 } };

/** The older daemon, plus the three routes the dashboard reads a run's stages from. */
function daemonWithRun(sessions: unknown) {
  const run = olderDaemon(INBOX_WITH_RUN);
  const base = run.io.fetch!;
  run.io.fetch = async (url, init) => {
    const { pathname, search } = new URL(url);
    if (pathname === "/dispatch/sessions") return new Response(JSON.stringify({ sessions }), { status: 200 });
    if (pathname === "/api/workflow-runs") return new Response(JSON.stringify({ items: [{ id: "run-1" }], nextCursor: null }), { status: 200 });
    if (pathname === "/api/workflow-runs/run-1") return new Response(JSON.stringify(ladderDetail("gate")), { status: 200 });
    run.urls.push(search);
    return base(url, init);
  };
  return run;
}

test("a finished run's pipeline is read the way the dashboard reads it, and its round reads Round 1 of 15", async () => {
  const run = daemonWithRun([{ sessionId: "s-1", taskId: "task-1" }]);
  assert.equal(await runCli(["herdr", "tree"], run.io), 0);
  const task = HerdrTreeSchema.parse(JSON.parse(run.out.join(""))).groups[0]!.tasks[0]!;
  assert.deepEqual(task.stages.map((stage) => stage.tone), ["passed", "passed", "passed"], "the inbox sent none, the run's detail has three");
  assert.deepEqual(task.rounds, { current: 1, total: 15 });
  assert.equal(task.afterWork, "no-mistakes-review-high-rigor · Round 1 of 15");
});

test("a task with no session, or whose run cannot be read, has no pipeline and no error", async () => {
  const none = daemonWithRun([]);
  assert.equal(await runCli(["herdr", "tree"], none.io), 0);
  const task = HerdrTreeSchema.parse(JSON.parse(none.out.join(""))).groups[0]!.tasks[0]!;
  assert.deepEqual(task.stages, []);
  assert.deepEqual(task.rounds, { current: 1, total: 15 }, "the round still reads from the inbox");

  const broken = daemonWithRun([{ sessionId: "s-1", taskId: "task-1" }]);
  const inner = broken.io.fetch!;
  broken.io.fetch = async (url, init) => (new URL(url).pathname === "/api/workflow-runs/run-1" ? new Response("{}", { status: 200 }) : inner(url, init));
  assert.equal(await runCli(["herdr", "tree"], broken.io), 0);
  assert.deepEqual(HerdrTreeSchema.parse(JSON.parse(broken.out.join(""))).groups[0]!.tasks[0]!.stages, []);
});

const PR_URL = "https://github.com/acme/app/pull/7";
const prTask = (pr: { checks: string | null }) => ({ ...WAITING_ITEM, pending: undefined, state: "running", pr: { number: 7, url: PR_URL, ...pr } });

/** The older daemon, serving the live sessions the way `GET /api/sessions` does. */
function daemonWithPrs(item: unknown, sessions: unknown) {
  const run = olderDaemon({ ...INBOX, items: [item], needsYou: [] });
  const base = run.io.fetch!;
  run.io.fetch = async (url, init) => (new URL(url).pathname === "/api/sessions" ? new Response(JSON.stringify(sessions), { status: 200 }) : base(url, init));
  return run;
}

async function pullRequestsOf(run: ReturnType<typeof olderDaemon>) {
  assert.equal(await runCli(["herdr", "tree"], run.io), 0);
  return HerdrTreeSchema.parse(JSON.parse(run.out.join(""))).groups[0]!.tasks[0]!.prs;
}

test("a pull request takes its state from the live session that watches it", async () => {
  for (const state of ["open", "merged", "closed"]) {
    const prs = await pullRequestsOf(daemonWithPrs(prTask({ checks: null }), [{ prUrl: PR_URL, prState: state }]));
    assert.deepEqual(prs.map((pr) => pr.state), [state]);
  }
});

test("with no session watching it, a pull request that reports checks is open, and one without stays unknown", async () => {
  assert.deepEqual((await pullRequestsOf(daemonWithPrs(prTask({ checks: "passing" }), []))).map((pr) => pr.state), ["open"]);
  assert.deepEqual((await pullRequestsOf(daemonWithPrs(prTask({ checks: null }), []))).map((pr) => pr.state), [null]);
});
