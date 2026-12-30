// Headless mode phase 4: the read-only inbox, the config view and the pure rules behind them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { WorkflowManager } from "../src/server/workflows/manager.ts";
import type { InboxRunFacts } from "../src/shared/home-dispatch-inbox.ts";
import type { WorkflowCommandArtifactDescriptor, WorkflowRunDetail, WorkflowRunStatus } from "../src/shared/workflow.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-dispatch-inbox-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const shared = await import("../src/shared/home-dispatch-inbox.ts");
const { HomeDispatchInboxSchema, INBOX_STATES } = await import("../src/shared/home-dispatch.ts");
const { mkTask, mkMuxHandle } = await import("./helpers/session-fixture.ts");
const { HookIngestSchema } = await import("../src/shared/protocol.ts");
const { reviewerRowsFor, reviewerFailureClass, runChecksFor } = await import("../src/server/home-dispatch/reviewers.ts");
const { sessionCard } = await import("../src/modv2/hooks/inbox-card.ts");
const { setLauncherPrompt } = await import("../src/server/home-dispatch/config.ts");
const { revisionHashFor } = await import("../src/server/home-dispatch/approval.ts");
const { buildInbox, globalOf } = await import("../src/server/home-dispatch/inbox.ts");
const { LADDER_NODE, attempt, ladderDetail } = await import("./helpers/workflow-ladder.ts");
const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const reviews = new ReviewManager(registry);
let fakeRuns: unknown[] = [];
const fakeDetails = new Map<string, WorkflowRunDetail>();
const readCommandOutput: WorkflowManager["readCommandOutput"] = () => null;
const fakeWorkflows = {
  runs: () => fakeRuns,
  bindingSummaries: () => [],
  runEndedReason: () => null,
  run: (id: string) => (fakeDetails.has(id) ? { kind: "found", detail: fakeDetails.get(id) } : { kind: "missing" }),
  localPlanPublication: () => null,
  readCommandOutput,
};
const app = buildApp({
  registry, reviews, tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflowRouter: createTestWorkflowRouter({ runs: () => fakeRuns as never }),
  workflows: fakeWorkflows as never,
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };
const cliHeaders = { ...headers, "x-harness-surface": "cli" };

// The daemon's own bridge (src/server/index.ts): a flag change recounts the sessions it affects.
const stopFlagBridge = flags.onFeatureFlagsChanged((config) => registry.emitFeatureFlags(config));
after(() => stopFlagBridge());

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
  fakeRuns = [];
  fakeDetails.clear();
});

// ---- fixtures ---------------------------------------------------------------------------

const discovered: DiscoveredSession[] = [];
/** A live terminal session the task can be bound to, found through discovery as the daemon finds one. */
function liveSession(id: string): string {
  if (!discovered.some((d) => d.syntheticId === id)) {
    discovered.push({
      syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: join(home, "worker", id), gitBranch: "feature",
      pid: 1, tty: "ttys1", terminals: [mkMuxHandle({ session: id, windowName: "w", windowIndex: 0, paneId: `%${discovered.length + 1}` })],
      startedAt: 0,
    } as DiscoveredSession);
    registry.applyDiscovery(discovered);
  }
  return id;
}

interface Home { dir: string; repo: string; sessionId: string }

const register = (body: unknown) => app.request("/dispatch/sessions", { method: "POST", headers, body: JSON.stringify(body) });

/** A git repository with a home session registered in it. */
async function homeIn(name: string, sessionId = `home-${name}`): Promise<Home> {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  const res = await register({
    sessionId, harness: "claude", cwd: dir, clientVersion: "1.0.0", source: "startup", entrypoint: "cli",
    interactive: true, beforeFirstPrompt: true, launcherDisabled: false,
  });
  assert.equal(res.status, 200, await res.clone().text());
  return { dir, repo: realpathSync(dir), sessionId };
}

type Origin = { surface: "home-session" | "mctl" | null; repo: string | null; session?: string | null };

function addTask(over: Parameters<typeof mkTask>[0] & { id: string }, origin: Origin | null): void {
  registry.upsertTask(mkTask({ title: over.id, createdAt: 1_000, updatedAt: 1_000, ...over }));
  const o = origin ?? { surface: null, repo: null };
  openDb()
    .prepare(`UPDATE tasks SET origin_surface = ?, origin_repo = ?, origin_session_id = ? WHERE id = ?`)
    .run(o.surface, o.repo, o.session ?? null, over.id);
}

const get = (path: string, h: Record<string, string> = headers) => app.request(path, { headers: h });
async function inboxFor(h: Home, extra = "") {
  const res = await get(`/dispatch/inbox?session=${h.sessionId}&repo=${encodeURIComponent(h.repo)}${extra}`);
  assert.equal(res.status, 200, await res.clone().text());
  return HomeDispatchInboxSchema.parse(await res.json());
}

type ParsedInbox = ReturnType<typeof HomeDispatchInboxSchema.parse>;
/** The inbox is global, and tests share one registry: this is the part the daemon says is the caller's repository. */
function mine(inbox: ParsedInbox) {
  const items = inbox.items.filter((i) => i.inThisRepo);
  const ids = new Set(items.map((i) => i.taskId));
  const counts = Object.fromEntries(INBOX_STATES.map((st) => [st, items.filter((i) => i.state === st).length]));
  return { ...inbox, items, needsYou: inbox.needsYou.filter((id) => ids.has(id)), counts };
}

const QUESTION = { id: "q", question: "Keep or delete?", options: [{ id: "keep", label: "Keep" }, { id: "del", label: "Delete" }] };

// ---- the pure rules ---------------------------------------------------------------------

test("inboxStateFor maps task facts to the seven states and drops what has aged out", () => {
  const now = 10 * 24 * 3600 * 1000;
  const f = (over: Partial<Parameters<typeof shared.inboxStateFor>[0]>) =>
    shared.inboxStateFor({ taskStatus: "running", enabled: true, hasPending: false, sessionNeedsYou: false, run: null, settledAt: now, now, ...over });
  const run = (status: WorkflowRunStatus, over: Partial<InboxRunFacts> = {}): InboxRunFacts => ({ status, actionWait: null, ...over });
  assert.equal(f({ hasPending: true }), "waiting");
  assert.equal(f({ taskStatus: "dispatching", hasPending: true }), "waiting");
  assert.equal(f({}), "running");
  assert.equal(f({ taskStatus: "dispatching" }), "running");
  assert.equal(f({ run: run("blocked") }), "blocked");
  assert.equal(f({ run: run("waiting_for_action", { actionWait: "needs_operator" }) }), "blocked", "a session parked on a human question");
  assert.equal(f({ run: run("waiting_for_action", { actionWait: "pull_request_wrong_branch" }) }), "blocked");
  assert.equal(f({ run: run("waiting_for_action", { actionWait: "awaiting_pull_request" }) }), "running", "a wait that clears by itself is not a blocker");
  assert.equal(f({ run: run("waiting_for_action") }), "running", "an action wait with no reason is not a blocker");
  assert.equal(f({ run: run("waiting_for_session", { resumptionPolicy: "manual" }) }), "blocked", "a round only a manual resubmit restarts");
  assert.equal(f({ run: run("waiting_for_session", { resumptionPolicy: "auto", deliveryMode: "live" }) }), "running");
  assert.equal(f({ run: run("waiting_for_pr") }), "running", "a run in any other open status is still running");
  assert.equal(f({ hasPending: true, run: run("blocked") }), "waiting", "a pending question comes first");
  assert.equal(f({ taskStatus: "backlog" }), "queued");
  assert.equal(f({ taskStatus: "backlog", run: run("blocked", { attention: null }) }), "queued");
  assert.equal(f({ taskStatus: "backlog", run: run("blocked", { attention: {
    need: "hard", cause: "repair limit", since: 1, stopKey: "limit",
  } }) }), "blocked");
  assert.equal(f({ taskStatus: "backlog", enabled: false }), "shelved");
  assert.equal(f({ taskStatus: "hibernated" }), "shelved", "a hibernated task is parked until the operator resumes it");
  assert.equal(f({ taskStatus: "hibernated", hasPending: true }), "waiting");
  assert.equal(f({ taskStatus: "done" }), "ready");
  assert.equal(f({ taskStatus: "done", hasPending: true }), "waiting", "a finished task with an open request needs the person");
  assert.equal(f({ taskStatus: "done", hasPending: true, run: run("blocked") }), "waiting");
  assert.equal(f({ taskStatus: "failed", hasPending: true, settledAt: now - 3600 * 1000 }), "waiting", "an open request on a failed task");
  assert.equal(f({ taskStatus: "cancelled", hasPending: true, settledAt: now - 5 * 24 * 3600 * 1000 }), "waiting", "however long ago it was cancelled");
  assert.equal(f({ taskStatus: "failed", hasPending: false, settledAt: now - 3600 * 1000 }), "failed");
  assert.equal(f({ taskStatus: "done", run: run("running") }), "running", "its after-work run is still going");
  assert.equal(f({ taskStatus: "done", run: run("blocked") }), "blocked");
  assert.equal(f({ taskStatus: "done", run: run("waiting_for_action", { actionWait: "working" }) }), "running", "a finished task whose workflow awaits its session is still running");
  assert.equal(f({ taskStatus: "done", run: run("completed") }), "ready");
  assert.equal(f({ taskStatus: "done", settledAt: now - 7 * 24 * 3600 * 1000 - 1 }), null, "ready lasts 7 days");
  assert.equal(f({ taskStatus: "failed", settledAt: now - 3600 * 1000 }), "failed");
  assert.equal(f({ taskStatus: "cancelled", settledAt: now - 24 * 3600 * 1000 - 1 }), null, "failed lasts 24 hours");
});

test("needsYouOrder sorts waiting then blocked, each oldest first, by age and never by type", () => {
  const item = (taskId: string, state: "waiting" | "blocked" | "running", changedAt: number) => ({ taskId, state, changedAt });
  assert.deepEqual(
    shared.needsYouOrder([
      item("blocked-old", "blocked", 1), item("waiting-new", "waiting", 90), item("running", "running", 0),
      item("waiting-old", "waiting", 10), item("resident-mid", "waiting", 50), item("blocked-new", "blocked", 5),
    ]),
    ["waiting-old", "resident-mid", "waiting-new", "blocked-old", "blocked-new"],
  );
  assert.deepEqual(shared.needsYouOrder([item("b", "waiting", 5), item("a", "waiting", 5)]), ["a", "b"], "a tie is stable");
});

test("residentLoopLabel builds the 7.24 lines and sortResidents puts needs-you first", () => {
  const now = 1_000_000;
  const base = { name: "Janitor", builtIn: true, repos: 2, needsYou: false, iteration: 3, nextWakeAt: null, pauseReason: null, contextPercent: 41.6, costUsd: 0.4 };
  const label = (over: object, q?: string) => shared.residentLoopLabel({ ...base, loopState: "working", ...over } as never, now, q);
  assert.deepEqual(label({ needsYou: true }, "Rotate it?"), {
    mark: "▲", name: "Janitor", status: "waiting on you · iteration 3", asks: "asks: Rotate it?", extra: ["built-in", "2 repos", "ctx 42%"],
  });
  assert.equal(label({}).status, "working · iteration 3 · $0.40");
  assert.equal(label({ loopState: "waiting", nextWakeAt: now + 4 * 60_000 }).status, "waiting for wake · next wake 4m · iter 3");
  assert.equal(label({ loopState: "compacting" }).status, "compacting · iter 3");
  assert.equal(label({ loopState: "paused", pauseReason: "budget" }).status, "paused: budget · iter 3");
  assert.equal(label({ loopState: "paused", pauseReason: "budget" }).mark, "‖");
  assert.deepEqual(label({ repos: 0, builtIn: false, contextPercent: null }).extra, []);
  const sorted = shared.sortResidents([{ name: "b", needsYou: false }, { name: "z", needsYou: true }, { name: "a", needsYou: false }]);
  assert.deepEqual(sorted.map((r) => r.name), ["z", "a", "b"]);
});

test("receipts and approvals spell their lines as 7.8 does", () => {
  assert.equal(shared.receiptLine({ reviewId: "r", taskId: "t1", sent: "Keep", at: 1 }), 'sent "Keep" to t1');
  assert.equal(shared.approvalSent("plan", "abcdef0123"), "approve plan revision abcdef0");
  assert.equal(shared.approvalSent("review", "abcdef0123", "ship it"), "approve rev abcdef0: ship it");
  assert.equal(shared.approvalSent("reject", null), "reject");
  assert.equal(shared.approvalSent("reject", null, "no"), "reject: no");
  assert.equal(shared.workflowSlug("No-Mistakes Review (High Rigor)"), "no-mistakes-review-high-rigor");
  assert.match(shared.unreadableReceiptLine("r9"), /Answer delivered for review r9; the receipt could not be read\. Do not send it again\./);
});

// ---- the route --------------------------------------------------------------------------

test("flag off: the inbox, answers and config are the disabled 404", async () => {
  flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: false });
  for (const path of ["/dispatch/inbox?session=x", "/dispatch/config"]) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assert.equal(((await res.json()) as { feature: string }).feature, "headless-mode");
  }
  const answer = await app.request("/dispatch/answers", { method: "POST", headers, body: "{}" });
  assert.equal(answer.status, 404);
});

test("the inbox refuses an unregistered session, a missing session and repo=* from the mod, and allows repo=* to the cli", async () => {
  const h = await homeIn("refusals");
  assert.equal((await get("/dispatch/inbox?session=never-registered")).status, 403);
  assert.equal((await get("/dispatch/inbox")).status, 400);
  const star = await get(`/dispatch/inbox?session=${h.sessionId}&repo=*`);
  assert.equal(star.status, 403);
  assert.match(((await star.json()) as { error: string }).error, /command line only/);
  const elsewhere = await get(`/dispatch/inbox?session=${h.sessionId}&repo=${encodeURIComponent(home)}`);
  assert.equal(elsewhere.status, 403, "a home session reads only its own repository");
  assert.equal((await get("/dispatch/inbox?repo=*", cliHeaders)).status, 200);
  assert.equal((await get("/dispatch/inbox", cliHeaders)).status, 400, "the cli must name a repository");
});

test("the inbox lists a repository's tasks by state, with needs-you ordered by age and counts that add up", async () => {
  const h = await homeIn("states");
  const mine = { surface: "home-session" as const, repo: h.repo, session: h.sessionId };
  const now = Date.now();
  addTask({ id: "run-1", status: "running", sessionId: liveSession("w-run"), dispatchedAt: now - 60_000, repoRoot: h.repo }, mine);
  addTask({ id: "ask-late", status: "running", sessionId: liveSession("w-ask-late"), updatedAt: now - 1_000 }, mine);
  addTask({ id: "ask-early", status: "running", sessionId: liveSession("w-ask-early"), updatedAt: now - 2_000 }, mine);
  addTask({ id: "q-2", status: "backlog", enabled: true, backlogRank: 2_000, createdAt: now - 10 }, mine);
  addTask({ id: "q-1", status: "backlog", enabled: true, backlogRank: 1_000, createdAt: now - 5 }, mine);
  addTask({ id: "shelf", status: "backlog", enabled: false }, mine);
  addTask({ id: "done-pr", status: "done", completedAt: now - 1000, updatedAt: now - 1000, outcomeUrl: "https://github.com/o/r/pull/77" }, mine);
  addTask({ id: "old-done", status: "done", completedAt: now - 8 * 24 * 3600 * 1000, updatedAt: now - 8 * 24 * 3600 * 1000 }, mine);
  addTask({ id: "failed-1", status: "failed", completedAt: now - 1000, updatedAt: now - 1000 }, { surface: "mctl", repo: h.repo });
  // The age is the later of the task's update and its request's creation, so both are pinned.
  reviews.create("w-ask-late", "input", "Late", "Late?", [{ ...QUESTION, id: "q-late" }], { now: now - 1_000 });
  reviews.create("w-ask-early", "input", "Early", "Early?", [{ ...QUESTION, id: "q-early" }], { now: now - 2_000 });

  const inbox = await inboxFor(h);
  const byId = Object.fromEntries(inbox.items.map((i) => [i.taskId, i]));
  assert.deepEqual(Object.keys(byId).sort(), ["ask-early", "ask-late", "done-pr", "failed-1", "q-1", "q-2", "run-1", "shelf"]);
  assert.equal(byId["run-1"]!.state, "running");
  assert.equal(byId["run-1"]!.origin, "home-session");
  assert.equal(byId["failed-1"]!.origin, "mctl");
  assert.equal(byId["q-1"]!.queuePosition, 1);
  assert.equal(byId["q-2"]!.queuePosition, 2);
  assert.equal(byId["shelf"]!.state, "shelved");
  assert.equal(byId["done-pr"]!.state, "ready");
  assert.deepEqual(byId["done-pr"]!.pr, { number: 77, url: "https://github.com/o/r/pull/77", checks: null });
  assert.equal(byId["failed-1"]!.state, "failed");
  assert.equal(byId["ask-early"]!.state, "waiting");
  assert.deepEqual(inbox.needsYou, ["ask-early", "ask-late"], "oldest first");
  assert.deepEqual(inbox.counts, { waiting: 2, blocked: 0, ready: 1, running: 1, queued: 2, shelved: 1, failed: 1 });
  assert.equal(inbox.dashboardOnly, 0);
  assert.ok(inbox.slots.ceiling >= 1 && inbox.slots.used >= 0);
  assert.equal(byId["run-1"]!.agent, "claude");
  assert.equal(byId["run-1"]!.runtime, "terminal");
  assert.equal(typeof byId["run-1"]!.canMessage, "boolean");
  assert.ok(byId["run-1"]!.elapsedMs! >= 60_000);
  // When it started, which the mod's shortcuts number sessions by; a task in the backlog has not.
  assert.equal(typeof byId["run-1"]!.startedAt, "number");
  assert.ok(byId["run-1"]!.startedAt! <= Date.now() - 60_000);
  assert.equal(byId["q-1"]!.startedAt, undefined);
  assert.equal(byId["shelf"]!.startedAt, undefined);
  const pending = byId["ask-early"]!.pending!;
  assert.deepEqual(
    { kind: pending.kind, question: pending.question, options: pending.options, allowsText: pending.allowsText, dashboardOnly: pending.dashboardOnly },
    { kind: "question", question: "Keep or delete?", options: ["Keep", "Delete"], allowsText: false, dashboardOnly: false },
  );
});

test("a question's pending block names the recommended option, and a multi-select one keeps the dashboard link for an older mod", async () => {
  const h = await homeIn("answer-dialog-pending");
  const mine = { surface: "home-session" as const, repo: h.repo, session: h.sessionId };
  addTask({ id: "ad-single", status: "running", sessionId: liveSession("w-ad-single"), repoRoot: h.repo }, mine);
  addTask({ id: "ad-multi", status: "running", sessionId: liveSession("w-ad-multi"), repoRoot: h.repo }, mine);
  const asked = reviews.create("w-ad-single", "input", "Q", "Keep?", [{
    ...QUESTION, options: [{ id: "keep", label: "Keep" }, { id: "del", label: "Delete", recommended: true }],
  }]);
  const multiAsked = reviews.create("w-ad-multi", "input", "Q", "Which?", [{
    id: "q", question: "Which packages?", multiSelect: true, allowOther: true,
    options: [{ id: "web", label: "web" }, { id: "server", label: "server" }, { id: "cli", label: "cli" }],
  }]);
  const inbox = await inboxFor(h);
  const single = inbox.items.find((i) => i.taskId === "ad-single")!.pending!;
  assert.equal(single.recommended, "Delete");
  assert.equal(single.multiSelect, undefined, "absent for a single-choice question");
  assert.equal(single.dashboardOnly, false);
  const multi = inbox.items.find((i) => i.taskId === "ad-multi")!.pending!;
  assert.deepEqual(
    { kind: multi.kind, options: multi.options, multiSelect: multi.multiSelect, allowsText: multi.allowsText, dashboardOnly: multi.dashboardOnly, recommended: multi.recommended },
    { kind: "question", options: ["web", "server", "cli"], multiSelect: true, allowsText: true, dashboardOnly: true, recommended: undefined },
  );
  // The inbox is global and the registry shared: settled, these leave the other tests' counts alone.
  for (const review of [asked, multiAsked]) reviews.resolve(review.id, "answer", "done", "human", null);
});

test("an item carries task shaping's state when the source has one, and nothing until then", async () => {
  const h = await homeIn("shaping");
  addTask({ id: "t-shaped", status: "running" }, { surface: "home-session", repo: h.repo, session: h.sessionId });
  addTask({ id: "t-plain", status: "running" }, { surface: "home-session", repo: h.repo, session: h.sessionId });
  // The stub (task-shaping Phase 2 is not on main): no item has the field, and the response still parses.
  const stub = await inboxFor(h);
  for (const item of stub.items) assert.equal("shaping" in item, false, item.taskId);

  const resolved = { caller: { surface: "home-session" as const, sessionId: h.sessionId, repoRoot: h.repo }, sessionId: h.sessionId, allRepos: false };
  const shaped = buildInbox({ registry, workflows: undefined }, resolved, Date.now(),
    (task) => (task.id === "t-shaped" ? { state: "shaping-context", summary: "Shaping context" } : undefined));
  const parsed = HomeDispatchInboxSchema.parse(shaped);
  assert.deepEqual(parsed.items.find((i) => i.taskId === "t-shaped")?.shaping, { state: "shaping-context", summary: "Shaping context" });
  assert.equal("shaping" in parsed.items.find((i) => i.taskId === "t-plain")!, false, "absent, never null or empty");
});

test("the inbox is a pure read: polling it settles nothing and writes nothing", async () => {
  const h = await homeIn("pure");
  addTask({ id: "pure-ask", status: "running", sessionId: liveSession("w-pure") }, { surface: "home-session", repo: h.repo });
  const review = reviews.create("w-pure", "input", "Q", "Why?", null);
  const before = JSON.stringify(openDb().prepare(`SELECT * FROM reviews WHERE id = ?`).get(review.id));
  const receipts = () => (openDb().prepare(`SELECT count(*) AS n FROM home_dispatch_receipts`).get() as { n: number }).n;
  const n = receipts();
  await inboxFor(h);
  await inboxFor(h);
  assert.equal(JSON.stringify(openDb().prepare(`SELECT * FROM reviews WHERE id = ?`).get(review.id)), before);
  assert.equal(registry.getReview(review.id)?.status, "pending");
  assert.equal(receipts(), n);
});

test("the inbox is global: every origin and repository is listed, and inThisRepo is the daemon's answer for the caller", async () => {
  const a = await homeIn("scope-a");
  const b = await homeIn("scope-b");
  addTask({ id: "a-task", status: "running" }, { surface: "home-session", repo: a.repo, session: a.sessionId });
  addTask({ id: "b-task", status: "running", repoRoot: b.repo }, { surface: "mctl", repo: b.repo, session: null });
  addTask({ id: "dash-a", status: "running", repoRoot: a.repo }, null);
  addTask({ id: "dash-b", status: "running", repoRoot: b.repo }, null);
  addTask({ id: "a-moved", status: "running" }, { surface: "home-session", repo: a.repo, session: b.sessionId });
  const ids = ["a-task", "b-task", "dash-a", "dash-b", "a-moved"];

  const forA = await inboxFor(a);
  for (const id of ids) assert.ok(forA.items.some((i) => i.taskId === id), `${id} is listed for a session in another repository`);
  const flag = (inbox: ParsedInbox, id: string) => inbox.items.find((i) => i.taskId === id)!;
  assert.deepEqual(ids.filter((id) => flag(forA, id).inThisRepo).sort(), ["a-moved", "a-task", "dash-a"]);
  const forB = await inboxFor(b);
  assert.deepEqual(ids.filter((id) => flag(forB, id).inThisRepo).sort(), ["a-moved", "b-task", "dash-b"], "its own task from another repository is its own");

  assert.equal(flag(forA, "dash-a").origin, "dashboard");
  assert.equal(flag(forA, "b-task").origin, "mctl");
  assert.equal(flag(forA, "a-task").origin, "home-session");
  assert.equal(flag(forA, "b-task").repoRoot, b.repo);
  assert.equal(flag(forA, "b-task").repoName, "scope-b");
  assert.equal(flag(forA, "dash-a").repoName, "scope-a");

  // The cli sees the same list; naming a repository only moves `inThisRepo`.
  const cliA = HomeDispatchInboxSchema.parse(await (await get(`/dispatch/inbox?repo=${encodeURIComponent(a.repo)}`, cliHeaders)).json());
  for (const id of ids) assert.ok(cliA.items.some((i) => i.taskId === id), id);
  assert.equal(flag(cliA, "dash-a").inThisRepo, true);
  assert.equal(flag(cliA, "dash-b").inThisRepo, false);
  const all = HomeDispatchInboxSchema.parse(await (await get("/dispatch/inbox?repo=*", cliHeaders)).json());
  for (const id of ids) assert.equal(flag(all, id).inThisRepo, false, "no repository named, so nothing is this repository's");
});

test("counts and the global block come from one computation and agree", async () => {
  const a = await homeIn("agree-a");
  addTask({ id: "agree-run", status: "running", repoRoot: a.repo }, null);
  addTask({ id: "agree-ask", status: "running", repoRoot: join(home, "elsewhere"), sessionId: liveSession("w-agree") }, null);
  reviews.create("w-agree", "input", "Q", "Q?", [QUESTION]);
  const res = await get(`/dispatch/inbox?session=${a.sessionId}&repo=${encodeURIComponent(a.repo)}`);
  const body = (await res.json()) as { counts: Record<string, number>; global: Record<string, unknown>; needsYou: string[]; items: { state: string }[] };
  for (const st of ["running", "waiting", "blocked", "queued", "ready"]) assert.equal(body.global[st], body.counts[st], st);
  assert.equal(body.counts.waiting, body.items.filter((i) => i.state === "waiting").length);
  assert.ok(body.needsYou.includes("agree-ask"), "a dashboard question in another repository needs the person");
});

test("a blocked run puts its task in needs-you after the waiting ones, and the run block carries its rows", async () => {
  const h = await homeIn("blocked");
  const sid = liveSession("w-blocked");
  addTask({ id: "blk", status: "done", sessionId: sid, completedAt: Date.now(), updatedAt: 5_000 }, { surface: "home-session", repo: h.repo });
  addTask({ id: "wait", status: "running", sessionId: liveSession("w-wait"), updatedAt: Date.now() }, { surface: "home-session", repo: h.repo });
  reviews.create("w-wait", "input", "Q", "Q?", [QUESTION]);
  fakeRuns = [{
    id: "run-blk", sessionId: sid, workflowId: "wf-1", workflowName: "General Review", workflowVersion: 4,
    status: "blocked", phase: "round_limit", round: 3, maxRepairRounds: 3, actionWait: null, updatedAt: 1,
  }];
  const inbox = mine(await inboxFor(h));
  assert.deepEqual(inbox.needsYou, ["wait", "blk"], "blocked after waiting, whatever its age");
  const blk = inbox.items.find((i) => i.taskId === "blk")!;
  assert.equal(blk.state, "blocked");
  assert.deepEqual(
    { slug: blk.run!.slug, version: blk.run!.version, status: blk.run!.status, phase: blk.run!.phase, step: blk.run!.step, of: blk.run!.of, blockedReason: blk.run!.blockedReason },
    { slug: "general-review", version: 4, status: "blocked", phase: "round_limit", step: 3, of: 3, blockedReason: "round_limit" },
  );
  assert.equal(inbox.counts.blocked, 1);
});

const SELF_CLEARING_WAITS = [
  "preparing", "awaiting_send", "awaiting_pickup", "working", "awaiting_proof", "capturing",
  "awaiting_pull_request", "awaiting_pushed_head", "queued_for_conversation",
] as const;
const PERSON_ONLY_WAITS = ["needs_operator", "pull_request_wrong_repository", "pull_request_wrong_branch"] as const;

/** A run summary as the daemon lists it, with only what a test varies. */
const runSummary = (sid: string, over: Record<string, unknown>) => ({
  id: "run-x", sessionId: sid, workflowId: "wf", workflowName: "General Review", workflowVersion: 1,
  status: "running", phase: "p", round: 1, maxRepairRounds: 3, actionWait: null, updatedAt: 1, ...over,
});

test("a session whose workflow is waiting on it to open a pull request is running, not in needs-you", async () => {
  const h = await homeIn("self-clearing");
  const sid = liveSession("w-self-clearing");
  addTask({ id: "t-self", status: "running", sessionId: sid, updatedAt: Date.now() }, { surface: "home-session", repo: h.repo });
  fakeRuns = [runSummary(sid, { status: "waiting_for_action", actionWait: "awaiting_pull_request" })];
  const inbox = await inboxFor(h);
  const item = inbox.items.find((i) => i.taskId === "t-self")!;
  assert.equal(item.pending, undefined, "no question is pending");
  assert.equal(item.state, "running");
  assert.equal(inbox.needsYou.includes("t-self"), false);
  assert.equal(item.run?.blockedReason, null, "a wait that clears itself is not described as a blocker");
});

test("every self-clearing action wait is running and every person-only wait needs you", async () => {
  const h = await homeIn("wait-reasons");
  const sid = liveSession("w-wait-reasons");
  addTask({ id: "t-reasons", status: "done", sessionId: sid, completedAt: Date.now(), updatedAt: 5_000 }, { surface: "home-session", repo: h.repo });
  const itemFor = async (actionWait: string) => {
    fakeRuns = [runSummary(sid, { status: "waiting_for_action", actionWait })];
    const inbox = await inboxFor(h);
    return { item: inbox.items.find((i) => i.taskId === "t-reasons")!, listed: inbox.needsYou.includes("t-reasons") };
  };
  for (const reason of SELF_CLEARING_WAITS) {
    const { item, listed } = await itemFor(reason);
    assert.equal(item.state, "running", reason);
    assert.equal(listed, false, reason);
    assert.equal(item.run?.blockedReason, null, reason);
  }
  for (const reason of PERSON_ONLY_WAITS) {
    const { item, listed } = await itemFor(reason);
    assert.equal(item.state, "blocked", reason);
    assert.equal(listed, true, reason);
    assert.equal(item.run?.blockedReason, reason);
  }
});

test("a repair round that will not resume without a person needs you; one that resumes itself does not", async () => {
  const h = await homeIn("parked-round");
  const sid = liveSession("w-parked-round");
  addTask({ id: "t-parked", status: "done", sessionId: sid, completedAt: Date.now(), updatedAt: 5_000 }, { surface: "home-session", repo: h.repo });
  const stateOf = async (over: Record<string, unknown>) => {
    fakeRuns = [runSummary(sid, { status: "waiting_for_session", ...over })];
    const inbox = await inboxFor(h);
    return { state: inbox.items.find((i) => i.taskId === "t-parked")!.state, listed: inbox.needsYou.includes("t-parked") };
  };
  assert.deepEqual(await stateOf({ resumptionPolicy: "auto", deliveryMode: "live" }), { state: "running", listed: false });
  assert.deepEqual(await stateOf({}), { state: "running", listed: false }, "an older daemon that does not say reads as self-resuming");
  assert.deepEqual(await stateOf({ resumptionPolicy: "manual", deliveryMode: "live" }), { state: "blocked", listed: true });
  assert.deepEqual(await stateOf({ resumptionPolicy: "auto", deliveryMode: "preview" }), { state: "blocked", listed: true });
});

test("a question still needs you whatever the workflow is doing", async () => {
  const h = await homeIn("question-wins");
  const sid = liveSession("w-question-wins");
  addTask({ id: "t-q", status: "running", sessionId: sid, updatedAt: Date.now() }, { surface: "home-session", repo: h.repo });
  reviews.create(sid, "input", "Q", "Q?", [QUESTION]);
  fakeRuns = [runSummary(sid, { status: "waiting_for_action", actionWait: "awaiting_pull_request" })];
  const inbox = await inboxFor(h);
  assert.equal(inbox.items.find((i) => i.taskId === "t-q")!.state, "waiting");
  assert.equal(inbox.needsYou.includes("t-q"), true);
});

test("an inactive intent card is not in needs-you, an active one is, and a question asked while the agent kept working still is", async () => {
  const h = await homeIn("inactive-ask");
  // A real intent card, filed the way the classifier files one, on an SDK session a task owns.
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled: true }).ok, true);
  const sdk = registry.registerSdkSession({ id: "sdk:inactive-ask", agent: "claude", name: "inactive-ask", cwd: join(home, "worker", "inactive-ask"), agentSessionId: "agent:inactive-ask" });
  registry.captureAcceptedPrompt(sdk.id, "Ship the parser", "agent:inactive-ask");
  registry.resolveGoal(sdk.id, {
    objective: "Ship the parser", text: "Ship the parser", source: "model", relationship: "initial", rationale: "opening request",
    objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [],
  }, "Ship the parser");
  addTask({ id: "t-card", status: "running", sessionId: sdk.id, updatedAt: Date.now() }, { surface: "home-session", repo: h.repo });
  registry.captureAcceptedPrompt(sdk.id, "actually just write the docs", "agent:inactive-ask");
  const goal = registry.getGoal(sdk.id)!;
  const { refinerIntentHooks } = await import("../src/server/intent/proposals.ts");
  const filed = refinerIntentHooks(registry, reviews).decide(registry.getSession(sdk.id)!, {
    relationship: "replace", objective: "Write the docs", rationale: "a new deliverable",
    instruction: "actually just write the docs", revision: goal.promptRevision, objectiveVersion: goal.objectiveVersion,
  });
  assert.deepEqual(filed, { kind: "filed" });
  const card = registry.pendingReviews(sdk.id)[0]!;

  // A question the agent asked while it kept working: message mode needs `snoozable`.
  addTask({ id: "t-async", status: "running", sessionId: liveSession("w-async"), updatedAt: Date.now() }, { surface: "home-session", repo: h.repo });
  const asked = reviews.create("w-async", "input", "Async", "Async?", [{ ...QUESTION, id: "q-async" }], { waitMode: "message", snoozable: true });
  assert.equal(asked.waitMode, "message", "the fixture is a message-mode question");

  try {
    // Active: the preview is on and the card is current, so it is a request the person owes.
    assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled: true }).ok, true);
    assert.equal(registry.reviewStillApplies(card), true);
    const active = await inboxFor(h);
    assert.equal(active.needsYou.includes("t-card"), true, "an active card needs the person");
    assert.equal(active.needsYou.includes("t-async"), true);

    // Inactive: turning the preview off makes the real predicate reject the same card.
    assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled: false }).ok, true);
    assert.equal(registry.reviewStillApplies(card), false);
    const inactive = await inboxFor(h);
    assert.equal(inactive.needsYou.includes("t-card"), false, "an inactive card is not owed an answer");
    assert.equal(inactive.items.find((i) => i.taskId === "t-card")?.pending, undefined);
    assert.equal(inactive.items.some((i) => i.taskId.startsWith("review:") && i.pending?.reviewId === card.id), false, "nor listed as an unattributed item");
    assert.equal(inactive.needsYou.includes("t-async"), true, "a question asked while the agent kept working is still a question");
  } finally {
    flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled: false });
  }
});

test("a self-clearing wait in one repository never hides a blocker in another", async () => {
  const h = await homeIn("two-repos");
  const sid = liveSession("w-two-repos");
  addTask({ id: "t-two", status: "done", sessionId: sid, completedAt: Date.now(), updatedAt: 5_000 }, { surface: "home-session", repo: h.repo });
  const wait = runSummary(sid, { id: "run-wait", status: "waiting_for_action", actionWait: "awaiting_pull_request", updatedAt: 99 });
  const wrong = runSummary(sid, { id: "run-wrong", status: "waiting_for_action", actionWait: "pull_request_wrong_branch", updatedAt: 1 });
  for (const runs of [[wait, wrong], [wrong, wait]]) {
    fakeRuns = runs;
    const inbox = await inboxFor(h);
    const item = inbox.items.find((i) => i.taskId === "t-two")!;
    assert.equal(item.state, "blocked");
    assert.equal(item.run?.blockedReason, "pull_request_wrong_branch", "the card names the real blocker, not the later wait");
    assert.equal(inbox.needsYou.includes("t-two"), true);
  }
  fakeRuns = [wait, runSummary(sid, { id: "run-queued", status: "waiting_for_action", actionWait: "queued_for_conversation", updatedAt: 2 })];
  const clear = await inboxFor(h);
  assert.equal(clear.items.find((i) => i.taskId === "t-two")!.state, "running");
  assert.equal(clear.needsYou.includes("t-two"), false);
});

test("an item names the model its live session runs, and leaves it out until one is known", async () => {
  const h = await homeIn("model");
  const sid = liveSession("w-model");
  addTask({ id: "t-model", status: "running", sessionId: sid, updatedAt: Date.now() }, { surface: "home-session", repo: h.repo });
  const item = async () => mine(await inboxFor(h)).items.find((i) => i.taskId === "t-model")!;
  assert.equal((await item()).model, undefined, "no session has reported a model yet");
  const session = registry.getSession(sid)! as { meta: unknown; configuredModel?: string | null };
  session.configuredModel = "claude-opus-4-8";
  assert.equal((await item()).model, "Opus 4.8", "the launch model, by its card name");
  session.meta = { model: "Sonnet 5", modelId: "claude-sonnet-5", longContext: false };
  assert.equal((await item()).model, "Sonnet 5", "the model the session last reported wins");
});

test("an open run carries its stages and the one it is on; a finished run carries none", async () => {
  const h = await homeIn("stages");
  const sid = liveSession("w-stages");
  addTask({ id: "t-stages", status: "running", sessionId: sid, updatedAt: Date.now() }, { surface: "home-session", repo: h.repo });
  const summary = (status: string) => ({
    id: "run-stages", sessionId: sid, workflowId: "wf", workflowName: "General Review", workflowVersion: 1, status, phase: "p", round: 1, maxRepairRounds: 3, actionWait: null, updatedAt: 1,
  });
  fakeDetails.set("run-stages", ladderDetail("changes"));
  fakeRuns = [summary("running")];
  const run = () => inboxFor(h).then((inbox) => inbox.items.find((i) => i.taskId === "t-stages")!.run!);
  const open = await run();
  assert.deepEqual(open.stages?.map((stage) => stage.tone), ["passed", "passed", "failed"]);
  assert.ok(open.stages?.every((stage) => (stage.members?.length ?? 0) > 0), "each stage forwards its members");
  assert.equal(open.stageIndex, 2, "the stage that asked for changes");
  fakeRuns = [summary("completed")];
  const done = await run();
  assert.equal(done.stages, undefined, "a finished run's ladder is not read again");
  fakeDetails.clear();
  fakeRuns = [summary("running")];
  assert.equal((await run()).stages, undefined, "a run whose detail cannot be read has no stage list");
});

test("the headless Inbox limits stage failure evidence and retained references to the caller's repository", async (t) => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  overrideFeatureFlag(t, "workflow-inbox-stage-ledger", true);
  const owner = await homeIn("ledger-owner");
  const other = await homeIn("ledger-other");
  const taskId = "t-ledger-owner";
  const sessionId = liveSession("w-ledger-owner");
  addTask({ id: taskId, status: "running", sessionId, repoRoot: owner.repo, createdAt: 1 }, { surface: "home-session", repo: owner.repo });

  const excerpt = "Type mismatch in the retained check output.";
  const error = "The repository check could not complete.";
  const artifact: WorkflowCommandArtifactDescriptor = {
    id: "retained-typecheck-output", kind: "stdout", retainedBytes: excerpt.length, observedBytes: excerpt.length,
    droppedBytes: 0, sha256: null, captureState: "complete", availability: "retained", unavailableReason: null,
  };
  const detail = ladderDetail("changes");
  const checked = attempt(LADDER_NODE.typecheck, { state: "error", verdict: null, error, commandArtifacts: [artifact] });
  detail.run.status = detail.summary.status = "blocked";
  detail.run.currentPhase = detail.summary.phase = "command_action_required";
  detail.run.gateState = { nodeId: checked.nodeId, attempts: checked.attempt, failedAttemptId: checked.id, error };
  detail.summary.attention = { need: "hard", cause: "Command needs operator action", since: 10, stopKey: "ledger-stop" };
  detail.summary.sessionId = sessionId;
  detail.summary.repoRoot = owner.repo;
  detail.binding.sessionRepoRoot = owner.repo;
  detail.attempts = [checked];
  fakeRuns = [detail.summary];
  fakeDetails.set(detail.run.id, detail);
  const reader = t.mock.method(fakeWorkflows, "readCommandOutput", () => ({ artifact, text: excerpt, nextCursor: null }));

  const read = async (repo: string) => {
    const res = await get(`/dispatch/inbox?repo=${encodeURIComponent(repo)}`, cliHeaders);
    assert.equal(res.status, 200, await res.clone().text());
    const payload = await res.text();
    const row = HomeDispatchInboxSchema.parse(JSON.parse(payload)).items.find((i) => i.taskId === taskId);
    assert.ok(row?.run?.attention, "both callers see the blocked run in the global Inbox");
    return { row, payload };
  };
  const sameRepo = await read(owner.repo);
  assert.equal(sameRepo.row.inThisRepo, true);
  assert.equal(sameRepo.row.run?.stageLedgerState, "available");
  const member = sameRepo.row.run?.stageLedger?.stages[0]?.members.find(({ nodeId }) => nodeId === checked.nodeId);
  assert.ok(member?.failure);
  assert.equal(member.failure.description, error);
  assert.equal(member.failure.evidence.excerpt, excerpt);
  assert.deepEqual(member.failure.artifacts, [{ kind: "stdout", state: "available", id: artifact.id }]);

  const outside = await read(other.repo);
  assert.equal(outside.row.inThisRepo, false);
  assert.equal(outside.row.run?.stageLedger, undefined);
  assert.equal(outside.row.run?.stageLedgerState, undefined);
  for (const evidence of [error, excerpt, artifact.id]) assert.equal(outside.payload.includes(evidence), false, evidence);
  assert.deepEqual(reader.mock.calls.map(({ arguments: args }) => args), [
    [{ runId: detail.run.id, attemptId: checked.id, artifactId: artifact.id, limit: 4096 }, "session"],
  ]);
});

test("a blocked run is not hidden by a completed run of the same session in another repository", async () => {
  const h = await homeIn("two-runs");
  const sid = liveSession("w-two-runs");
  addTask({ id: "t-two-runs", status: "running", sessionId: sid, updatedAt: Date.now() }, { surface: "home-session", repo: h.repo });
  const run = (id: string, status: string, updatedAt: number) => ({
    id, sessionId: sid, workflowId: "wf", workflowName: "General Review", workflowVersion: 1, status, phase: "p", round: 1, maxRepairRounds: 3, actionWait: null, updatedAt,
  });
  fakeRuns = [run("run-blocked", "blocked", 1), run("run-completed", "completed", 99)];
  const item = (await inboxFor(h)).items.find((i) => i.taskId === "t-two-runs")!;
  assert.equal(item.state, "blocked", "the later completed run does not hide the blocker");
  assert.equal(item.run?.status, "blocked");
  fakeRuns = [run("run-a", "running", 1), run("run-b", "completed", 99)];
  assert.equal((await inboxFor(h)).items.find((i) => i.taskId === "t-two-runs")!.run?.status, "running", "an open run beats an ended one");
});

test("a run that started before a task took over the session is not attached to that task", async () => {
  const h = await homeIn("run-owner");
  const sid = liveSession("w-run-owner");
  const mine = { surface: "home-session" as const, repo: h.repo, session: h.sessionId };
  // Task B took the session at 5 000; the run below is task A's, from before.
  addTask({ id: "t-run-owner", status: "running", sessionId: sid, dispatchedAt: 5_000, updatedAt: Date.now() }, mine);
  // A fake run list is enough: the run summary carries its own `startedAt`, so no table is read.
  const row = (id: string, status: string, startedAt: number) =>
    ({ id, sessionId: sid, workflowId: "wf", workflowName: "General Review", workflowVersion: 1, status, phase: "p", round: 1, maxRepairRounds: 3, actionWait: null, startedAt, updatedAt: startedAt });
  fakeRuns = [row("run-of-a", "blocked", 1_000)];
  const before = (await inboxFor(h)).items.find((i) => i.taskId === "t-run-owner")!;
  assert.equal(before.run, undefined, "an earlier task's run is not this task's");
  assert.equal(before.state, "running", "so its blocker does not put this task in needsYou");

  fakeRuns = [row("run-of-a2", "blocked", 1_000), row("run-of-b", "running", 6_000)];
  const after = (await inboxFor(h)).items.find((i) => i.taskId === "t-run-owner")!;
  assert.equal(after.run?.status, "running", "a run that started after the task did is its own");
  assert.equal(after.state, "running");
});

test("kindCounts split the counts by kind, and count a resident with no request though it is not an item", async () => {
  const h = await homeIn("kind-counts");
  const before = await inboxFor(h);
  addTask({ id: "kinds-idle-res", status: "running", kind: "resident", repoRoot: h.repo, sessionId: liveSession("w-kinds-idle") }, null);
  registry.upsertResidentRun({ id: "run-kinds-idle", profileId: "p", taskId: "kinds-idle-res", loopState: "working", iteration: 1 } as never);
  addTask({ id: "kinds-ship", status: "backlog", kind: "ship", enabled: false, repoRoot: h.repo }, null);

  const inbox = await inboxFor(h);
  assert.ok(inbox.kindCounts && before.kindCounts);
  assert.equal(inbox.items.some((i) => i.taskId === "kinds-idle-res"), false, "an idle resident is not listed");
  assert.equal(inbox.kindCounts.resident.running, before.kindCounts.resident.running + 1, "but it is counted");
  assert.equal(inbox.kindCounts.ship.shelved, before.kindCounts.ship.shelved + 1);
  for (const st of INBOX_STATES) {
    const byKind: number = Object.values(inbox.kindCounts).reduce((n, states) => n + states[st], 0);
    assert.equal(byKind, inbox.counts[st], `the kinds add up to the ${st} count`);
  }
});

test("a resident's pending request is an item with origin resident, visible by repository or with none", async () => {
  const h = await homeIn("resident");
  const other = await homeIn("resident-other");
  const mk = (id: string, repoRoot: string, over: object = {}) => {
    addTask({ id, status: "running", kind: "resident", repoRoot, sessionId: liveSession(`w-${id}`), ...over }, null);
    registry.upsertResidentRun({
      id: `run-${id}`, profileId: "p", profileRevision: 1, taskId: id, launchState: "launched", personaName: `Res ${id}`,
      loopState: "waiting", iteration: 2, lastSeq: 0, nextWakeAt: null, consumedGeneration: 0, pauseReason: null, wakeReason: null,
      runRequestedAt: null, createdAt: 1, compaction: { betweenIterations: true, nativeBackstop: false }, settings: {} as never,
    } as never);
    return reviews.create(`w-${id}`, "input", `Res ${id}`, "Rotate keys?", [QUESTION]);
  };
  mk("res-mine", h.repo);
  // A repository-less resident stores its workspace directory as `repoRoot`; that is not a repository.
  mk("res-none", join(home, "workspaces", "res-none"), { workspaceKind: "resident-workspace", extraRepos: [] });
  mk("res-other", other.repo);
  // A resident workspace with a repository attached belongs to that repository, not to everyone.
  mk("res-ws-other", join(home, "workspaces", "res-ws-other"), {
    workspaceKind: "resident-workspace",
    extraRepos: [{ repoRoot: other.repo, worktreePath: null, branch: null, provider: null, worktreeLeaseId: null, baseSha: null }] as never,
  });
  addTask({ id: "res-idle", status: "running", kind: "resident", repoRoot: h.repo, sessionId: liveSession("w-idle") }, null);
  registry.upsertResidentRun({ id: "run-idle", profileId: "p", taskId: "res-idle", loopState: "working", iteration: 1 } as never);

  const inbox = await inboxFor(h);
  const ids = inbox.items.map((i) => i.taskId).filter((id) => id.startsWith("res-")).sort();
  assert.deepEqual(ids, ["res-mine", "res-none", "res-other", "res-ws-other"], "every resident with a request, whatever its repository; an idle one is not listed");
  assert.deepEqual(mine(inbox).items.map((i) => i.taskId).sort(), ["res-mine", "res-none"], "inThisRepo: this repository, or none");
  const item = inbox.items.find((i) => i.taskId === "res-mine")!;
  assert.equal(item.origin, "resident");
  assert.equal(item.resident?.runId, "run-res-mine");
  assert.equal(item.pending?.kind, "resident-request");
  assert.equal(item.state, "waiting");
  const cli = HomeDispatchInboxSchema.parse(await (await get(`/dispatch/inbox?repo=${encodeURIComponent(h.repo)}`, cliHeaders)).json());
  assert.deepEqual(cli.items.filter((i) => i.resident).map((i) => i.taskId).sort(), ids, "the cli lists them too");
  const theirs = mine(await inboxFor(other)).items.map((i) => i.taskId).sort();
  assert.deepEqual(theirs, ["res-none", "res-other", "res-ws-other"], "the other repository sees its own residents, and the repository-less one");

  // The registration answer counts what the session's own inbox lists, residents' requests included.
  const res = await register({
    sessionId: "home-resident-again", harness: "claude", cwd: h.dir, clientVersion: "1.0.0", source: "resume", entrypoint: "cli",
    interactive: true, beforeFirstPrompt: false, launcherDisabled: false,
  });
  assert.equal(((await res.json()) as { counts: { waiting: number } }).counts.waiting, mine(inbox).needsYou.length);
  assert.equal(mine(inbox).needsYou.length, 2);
});

test("a managed plan, a diff, a plain plan and an unsupported form each carry the right pending block", async () => {
  const h = await homeIn("pending");
  const mine = { surface: "home-session" as const, repo: h.repo, session: h.sessionId };
  const bundle = { id: "approve-final-bundle", question: "Approve?", options: [{ id: "approve", label: "Approve final bundle" }, { id: "revise", label: "Needs revision" }] };
  const managedSid = liveSession("w-managed");
  addTask({ id: "t-managed", status: "running", sessionId: managedSid }, mine);
  const managed = reviews.create(managedSid, "plan-decisions", "Plan", "The plan body", [bundle]);
  openDb().prepare(`INSERT INTO managed_plan_reviews (review_id, plan_id, revision, session_id, task_id, manifest_hash) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(managed.id, "plan-9", 4, managedSid, "t-managed", "a".repeat(64));
  addTask({ id: "t-diff", status: "running", sessionId: liveSession("w-diff") }, mine);
  reviews.create("w-diff", "diff", "Diff", "--- a\n+++ b\n+hello", null);
  addTask({ id: "t-plain", status: "running", sessionId: liveSession("w-plain") }, mine);
  reviews.create("w-plain", "plan", "Plan", "# Plain plan", null);
  addTask({ id: "t-form", status: "running", sessionId: liveSession("w-form") }, mine);
  reviews.create("w-form", "plan-decisions", "Decide", "Body", [bundle, { ...bundle, id: "second" }, { ...bundle, id: "third" }]);

  const inbox = await inboxFor(h);
  const pending = (id: string) => inbox.items.find((i) => i.taskId === id)!.pending!;
  assert.deepEqual(
    { kind: pending("t-managed").kind, hash: pending("t-managed").revisionHash, link: pending("t-managed").link, dashboardOnly: pending("t-managed").dashboardOnly },
    { kind: "plan", hash: "a".repeat(64), link: "/?plan=plan-9&revision=4", dashboardOnly: false },
  );
  assert.equal(pending("t-diff").kind, "diff");
  assert.match(pending("t-diff").revisionHash ?? "", /^[0-9a-f]{64}$/);
  assert.equal(pending("t-plain").kind, "plan-review");
  assert.ok(pending("t-plain").revisionHash);
  assert.equal(pending("t-form").dashboardOnly, true);
  assert.equal(pending("t-form").decisions, 3);
  assert.equal(pending("t-form").kind, "plan-decisions");
  assert.equal(inbox.dashboardOnly, 1);
});

test("a review's revision hash changes with what the person is shown, and a question has none", () => {
  const review = (over: object) =>
    ({ id: "r", sessionId: "s", kind: "diff", title: "Diff", body: "+one", status: "pending", response: null, createdAt: 1, resolvedAt: null, ...over }) as never;
  const hash = (over: object) => revisionHashFor(review(over));
  assert.match(hash({}) ?? "", /^[0-9a-f]{64}$/);
  assert.equal(hash({}), hash({}), "stable for the same view");
  assert.notEqual(hash({}), hash({ body: "+two" }));
  assert.notEqual(hash({}), hash({ title: "Other" }));
  assert.notEqual(hash({}), hash({ kind: "plan" }), "a plain plan review hashes under its own kind");
  assert.equal(hash({ kind: "input" }), undefined);
});

test("subagent counts come from the SubagentStart and SubagentStop the registry recorded", async () => {
  const h = await homeIn("subs");
  const sid = "w-subs";
  liveSession(sid);
  const pane = discovered.find((d) => d.syntheticId === sid)!.terminals[0]!.paneId;
  const at = (ts: number, over: Record<string, unknown>) =>
    registry.applyHook(HookIngestSchema.parse({ agent: "claude", sessionId: `native-${sid}`, cwd: null, env: { tmuxPane: pane }, ts, ...over }));
  addTask({ id: "t-subs", status: "running", sessionId: sid }, { surface: "home-session", repo: h.repo });
  const counts = async () => (await inboxFor(h)).items.find((i) => i.taskId === "t-subs")!.subagents;
  assert.equal(await counts(), undefined, "no subagents recorded");
  for (const id of ["a1", "a2"]) {
    at(1_100, { event: "SubagentStart", agentId: id, agentType: "Explore" });
    at(1_200, { event: "PostToolUse", toolName: "Agent", agentTool: { agentId: id, status: "async_launched", subagentType: "Explore", description: id } });
  }
  assert.deepEqual(await counts(), { running: 2, finished: 0 });
  at(1_500, { event: "SubagentStop", agentId: "a1", agentType: "Explore", backgroundTasks: [{ id: "a2", type: "subagent", agentType: "Explore" }] });
  assert.deepEqual(await counts(), { running: 1, finished: 1 });
});

test("the registration answer's counts come from the inbox", async () => {
  const h = await homeIn("counts");
  addTask({ id: "c-run", status: "running" }, { surface: "home-session", repo: h.repo });
  addTask({ id: "c-ask", status: "running", sessionId: liveSession("w-count") }, { surface: "home-session", repo: h.repo });
  reviews.create("w-count", "input", "Q", "Q?", [QUESTION]);
  const res = await register({
    sessionId: "home-counts-2", harness: "claude", cwd: h.dir, clientVersion: "1.0.0", source: "resume", entrypoint: "cli",
    interactive: true, beforeFirstPrompt: false, launcherDisabled: false,
  });
  // Counted as the session's own inbox lists it: a repository-less resident's request from another
  // test is visible in every home session, so the expectation is read from the inbox, not hard coded.
  const own = mine(await inboxFor(h));
  assert.deepEqual(((await res.json()) as { counts: unknown }).counts, { running: 1, waiting: own.needsYou.length });
  assert.ok(own.needsYou.includes("c-ask"), "the repository's own waiting task is counted");
});

test("config view shows the launcher setting, and switching it off stops the launcher offer", async () => {
  const on = await get("/dispatch/config", cliHeaders);
  assert.deepEqual(await on.json(), { launcher: { prompt: true } });
  const h = await homeIn("config");
  assert.equal((await get(`/dispatch/config?session=${h.sessionId}`)).status, 200);
  assert.equal((await get("/dispatch/config?session=nobody")).status, 403);
  assert.equal((await get("/dispatch/config")).status, 400, "the mod must name its session");
  setLauncherPrompt(false);
  try {
    assert.deepEqual(await (await get("/dispatch/config", cliHeaders)).json(), { launcher: { prompt: false } });
    const res = await register({
      sessionId: "home-no-launcher", harness: "claude", cwd: h.dir, clientVersion: "1.0.0", source: "startup", entrypoint: "cli",
      interactive: true, beforeFirstPrompt: true, launcherDisabled: false,
    });
    assert.equal(((await res.json()) as { offerLauncher: boolean }).offerLauncher, false);
  } finally {
    setLauncherPrompt(true);
  }
});

// ---- reviewer rows ----------------------------------------------------------------------

function seedRun(runId: string, personas: string[]): { attempts: string[]; submission: string } {
  const db = openDb();
  const submission = `sub-${runId}`;
  db.prepare(
    `INSERT INTO workflow_submissions (id, run_id, round, segment, mode, trigger_source, trigger_key, evidence_fingerprint, context_json, evidence_json, status, created_at, updated_at)
     VALUES (?, ?, 1, 0, 'full', 'manual', ?, 'f', '{}', '{}', 'running', 1, 1)`,
  ).run(submission, runId, `key-${runId}`);
  const attempts = personas.map((name, i) => {
    const id = `att-${runId}-${i}`;
    db.prepare(
      `INSERT INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, persona_snapshot_json, input_fingerprint, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'running', ?, 'fp', 1, 1)`,
    ).run(id, submission, `node-${i}`, JSON.stringify({ name }));
    return id;
  });
  return { attempts, submission };
}

function seedCall(runId: string, submission: string, attemptId: string, over: Record<string, unknown>): void {
  const c = { runner: "codex", model: "gpt-6-sol", attempt: 1, state: "running", started: 100, finished: null, error: null, ...over };
  openDb().prepare(
    `INSERT INTO workflow_llm_calls (id, run_id, submission_id, node_attempt_id, purpose, runner_id, model_id, attempt, state, started_at, finished_at, error_code)
     VALUES (?, ?, ?, ?, 'persona_review', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(`call-${attemptId}-${c.attempt}`, runId, submission, attemptId, c.runner, c.model, c.attempt, c.state, c.started, c.finished, c.error);
}

test("reviewer rows follow the workflow's reviewer order with the latest attempt of each", () => {
  const { attempts, submission } = seedRun("run-rows", ["Quality", "Design", "Security", "Tests", "Docs"]);
  seedCall("run-rows", submission, attempts[0]!, { state: "succeeded", finished: 150 });
  seedCall("run-rows", submission, attempts[1]!, { state: "failed", attempt: 1, finished: 120, error: "agent binary codex not found" });
  seedCall("run-rows", submission, attempts[1]!, { state: "running", attempt: 2, started: 130 });
  seedCall("run-rows", submission, attempts[2]!, { state: "running" });
  seedCall("run-rows", submission, attempts[3]!, { state: "failed", runner: "claude", finished: 140, error: "signed out" });
  const rows = reviewerRowsFor("run-rows");
  assert.deepEqual(rows.map((r) => [r.name, r.state, r.attempt]), [
    ["Quality", "passed", 1], ["Design", "retrying", 2], ["Security", "running", 1], ["Tests", "failed", 1], ["Docs", "queued", 0],
  ]);
  assert.equal(rows[0]!.runner, "codex");
  assert.equal(rows[0]!.model, "gpt-6-sol");
  assert.equal(rows[0]!.startedAt, 100);
  assert.equal(rows[0]!.endedAt, 150);
  assert.deepEqual(rows[3]!.failure, { class: "signed-out", fix: "Sign in to Claude Code, then retry the review." });
  assert.equal(rows[2]!.failure, null);
  assert.equal(rows[4]!.startedAt, null);
  assert.deepEqual(reviewerRowsFor("no-such-run"), []);
});

test("a retried node is one row showing its latest attempt, for reviewers and for checks", () => {
  const { attempts, submission } = seedRun("run-retry", ["First", "Second"]);
  const db = openDb();
  seedCall("run-retry", submission, attempts[0]!, { state: "failed", finished: 120, error: "timeout" });
  // The first reviewer's node was retried as a second node attempt that is now running.
  db.prepare(
    `INSERT INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, persona_snapshot_json, input_fingerprint, created_at, updated_at)
     VALUES ('att-run-retry-0b', ?, 'node-0', 2, 'running', ?, 'fp', 2, 2)`,
  ).run(submission, JSON.stringify({ name: "First" }));
  seedCall("run-retry", submission, "att-run-retry-0b", { state: "running", started: 300 });
  seedCall("run-retry", submission, attempts[1]!, { state: "succeeded", finished: 150 });
  const rows = reviewerRowsFor("run-retry");
  assert.deepEqual(rows.map((r) => [r.name, r.state]), [["First", "running"], ["Second", "passed"]], "one row per reviewer, in order, with the retry's state");
  assert.equal(rows[0]!.startedAt, 300);

  for (const [att, state] of [["1", "error"], ["2", "completed"]] as const) {
    db.prepare(
      `INSERT INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at)
       VALUES (?, ?, 'lint', ?, ?, 'fp', 3, 3)`,
    ).run(`chk-retry-${att}`, submission, Number(att), state);
  }
  assert.deepEqual(runChecksFor("run-retry"), [{ name: "lint", state: "passed" }], "a check that failed and was retried shows the retry");
});

test("reviewer failure classes, and check rows from the run's non-reviewer nodes", () => {
  assert.equal(reviewerFailureClass("agent binary codex not found"), "not-installed");
  assert.equal(reviewerFailureClass("ENOENT"), "not-installed");
  assert.equal(reviewerFailureClass("signed_out"), "signed-out");
  assert.equal(reviewerFailureClass("model_unavailable"), "model-unavailable");
  assert.equal(reviewerFailureClass("timeout"), "timeout");
  assert.equal(reviewerFailureClass("provider_overloaded"), "provider");
  assert.equal(reviewerFailureClass("kaboom"), "other");
  assert.equal(reviewerFailureClass(null), "other");
  const { submission } = seedRun("run-checks", ["Only reviewer"]);
  const db = openDb();
  for (const [node, state] of [["lint", "completed"], ["tests", "running"], ["build", "error"], ["docs", "queued"]] as const) {
    db.prepare(
      `INSERT INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, 'fp', 1, 1)`,
    ).run(`chk-${node}`, submission, node, state);
  }
  assert.deepEqual(runChecksFor("run-checks"), [
    { name: "lint", state: "passed" }, { name: "tests", state: "running" }, { name: "build", state: "failed" }, { name: "docs", state: "pending" },
  ]);
  db.prepare(
    `INSERT INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, verdict_json, output_json, input_fingerprint, created_at, updated_at)
     VALUES ('chk-review', ?, 'coderabbit', 1, 'completed', ?, ?, 'fp', 1, 1)`,
  ).run(submission, JSON.stringify({ verdict: "fail" }), JSON.stringify({ slot: "coderabbit", status: "failed", changesRequested: true }));
  assert.deepEqual(runChecksFor("run-checks").at(-1), { name: "coderabbit", state: "failed", changesRequested: true });
  assert.equal(reviewerRowsFor("run-checks").length, 1, "a check is not a reviewer");
});

test("the compact Inbox renders a recorded CodeRabbit error and its safe cause", () => {
  const { submission } = seedRun("run-check-error", []);
  const db = openDb();
  const insert = db.prepare(
    `INSERT INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, output_json, error, input_fingerprint, created_at, updated_at)
     VALUES (?, ?, ?, 1, 'error', ?, ?, 'fp', 1, 1)`,
  );
  const error = "CodeRabbit reported a rate limit.\nTOKEN=secret";
  insert.run("legacy-review-error", submission, "coderabbit-old", JSON.stringify({ review: { status: "incomplete" } }), error);
  insert.run("new-review-error", submission, "custom-review", JSON.stringify({ codeRabbitExecutionError: true }), error);

  const checks = runChecksFor("run-check-error");
  assert.deepEqual(checks, [
    { name: "coderabbit-old", state: "failed" },
    { name: "custom-review", state: "failed", codeRabbitError: { cause: "CodeRabbit reported a rate limit." } },
  ]);
  const card = sessionCard({
    taskId: "review", title: "Review", kind: "ship", origin: "dashboard",
    state: "blocked", changedAt: 0, canMessage: false, agent: "codex", runtime: null,
    run: {
      workflowId: "review", slug: "review", version: 1, status: "blocked", phase: null, step: 1, of: 2,
      checks, blockedReason: null, reviewers: [],
    },
  }, 44);
  assert.deepEqual(card.lines.slice(-3).map((line) => line.map(({ text }) => text).join("")), [
    "╳ coderabbit-old", "Command failed to run · CodeRabbit", "CodeRabbit reported a rate limit.",
  ]);
});

test("the global block counts a task with several pending requests as one waiting task", async () => {
  const h = await homeIn("global-many");
  const deps = { registry, workflowRouter: createTestWorkflowRouter() };
  const globalNow = () => globalOf(buildInbox(deps, { caller: { surface: "cli", repoRoot: null }, sessionId: null, allRepos: true }));
  const waitingBefore = globalNow().waiting;
  const now = Date.now();
  addTask({ id: "g-many", status: "running", sessionId: liveSession("w-g-many"), updatedAt: now - 3_000 }, { surface: "home-session", repo: h.repo, session: h.sessionId });
  reviews.create("w-g-many", "input", "One", "One?", [{ ...QUESTION, id: "g-q1" }], { now: now - 3_000 });
  reviews.create("w-g-many", "input", "Two", "Two?", [{ ...QUESTION, id: "g-q2" }], { now: now - 2_000 });
  const scoped = await inboxFor(h);
  assert.ok(scoped.items.filter((i) => i.state === "waiting").length >= 2, "the scoped inbox lists each request as its own item");
  assert.equal(globalNow().waiting, waitingBefore + 1, "the global block counts the task once");
});

test("Needs you counts each verdict once, including sibling repositories, pending questions and taskless runs", async (t) => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  const h = await homeIn("attention");
  const sid = liveSession("w-attention");
  addTask({ id: "t-attention", status: "failed", sessionId: sid, updatedAt: 1, repoRoot: h.repo }, null);
  const stop = (id: string, status: string, need: string, since: number, session = sid) =>
    runSummary(session, { id, status, repoRoot: join(h.repo, id), updatedAt: since,
      attention: { need, since, cause: `cause of ${id}`, stopKey: id } });
  fakeRuns = [
    stop("stall", "running", "stall", 1),
    stop("failure", "failed", "failed", 3),
    stop("owed", "waiting_for_session", "owed", 2),
    stop("manual", "blocked", "hard", 4, liveSession("w-manual")),
    runSummary(sid, { status: "blocked", attention: null }),
  ];
  const listed = async () => {
    const inbox = await inboxFor(h);
    return inbox.needsYou.flatMap(id => {
      const item = inbox.items.find(i => i.taskId === id)!;
      if (!item.run?.attention) return [];
      assert.equal(item.changedAt, item.run.attention.since);
      assert.equal(item.state, "blocked");
      return [item.run.blockedReason];
    });
  };
  const expected = ["cause of owed", "cause of failure", "cause of manual", "cause of stall"];
  assert.deepEqual(await listed(), expected);
  reviews.create(sid, "input", "Q", "Q?", [QUESTION]);
  assert.deepEqual(await listed(), expected, "a question cannot hide a workflow");
  fakeRuns = [runSummary(sid, { status: "blocked", attention: null })];
  assert.deepEqual(await listed(), []);
});
