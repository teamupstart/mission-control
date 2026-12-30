// Headless mode: the inbox card after a workflow rebind. Runs of a workflow that is no longer bound
// never decide the card; the newly bound workflow does, and the replaced run is one line of history.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { randomUUID } from "node:crypto";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { tempDir } from "./temp-root.mjs";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-rebind-card-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { BUILTIN_WORKFLOWS } = await import("../src/server/workflows/builtin-workflows.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { HomeDispatchInboxItemSchema } = await import("../src/shared/home-dispatch.ts");
const { workflowSlug } = await import("../src/shared/home-dispatch-inbox.ts");
const { buildInbox } = await import("../src/server/home-dispatch/inbox.ts");
const { mkTask, mkMuxHandle } = await import("./helpers/session-fixture.ts");

const registry = new Registry();
const workflows = new WorkflowManager(registry);
const store = workflows.store;
after(async () => {
  await workflows.stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry), workflows,
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };
const setHeadless = (enabled: boolean) =>
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled }).ok, true);
beforeEach(() => setHeadless(true));

interface Home { dir: string; repo: string; sessionId: string }
async function homeIn(name: string): Promise<Home> {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  const sessionId = "home-" + name;
  const res = await app.request("/dispatch/sessions", {
    method: "POST", headers,
    body: JSON.stringify({
      sessionId, harness: "claude", cwd: dir, clientVersion: "1.0.0", source: "resume", entrypoint: "cli",
      interactive: true, beforeFirstPrompt: false, launcherDisabled: false,
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return { dir, repo: realpathSync(dir), sessionId };
}

const discovered: DiscoveredSession[] = [];
function liveSession(id: string, repoRoot: string): string {
  discovered.push({
    syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: join(home, "worker", id), gitBranch: "feature",
    pid: 1, tty: "ttys1", terminals: [mkMuxHandle({ session: id, windowName: "w", windowIndex: 0, paneId: "%" + (discovered.length + 1) })],
    startedAt: 0, repoRoot, gitRoot: repoRoot,
  } as DiscoveredSession);
  registry.applyDiscovery(discovered);
  return id;
}

const OLD = BUILTIN_WORKFLOWS[0]!;
const NEW = BUILTIN_WORKFLOWS[1]!;
const versionOf = (w: typeof OLD) => store.getWorkflowVersionById(w.definition.currentVersionId!)!;

/** A task whose session owns a run that spent its repair budget (round past the allowance) under OLD. */
function spentRun(name: string, repo: string, maxRepairRounds = 1) {
  const worker = liveSession("w-" + name, repo);
  const session = registry.getSession(worker)!;
  registry.upsertTask(mkTask({
    id: "t-" + name, title: name, status: "running", sessionId: worker, repoRoot: repo, createdAt: 1_000, updatedAt: 1_000,
  }));
  openDb().prepare("UPDATE tasks SET origin_surface = 'home-session', origin_repo = ? WHERE id = ?").run(repo, "t-" + name);
  const key = randomUUID();
  const binding = store.insertBinding({
    id: "binding-" + key, workflowVersionId: versionOf(OLD).id, noteKey: noteKeyFor(session), sessionId: worker,
    sessionAgent: "claude", sessionName: name, sessionCwd: repo, sessionRepoRoot: repo, repoRoot: "",
    triggerMode: "manual", deliveryMode: "preview", maxRepairRounds, now: Date.now(),
  });
  const { run } = store.createInitialSubmission({
    id: key, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: key, now: Date.now(),
  }, { id: "submission-" + key, triggerSource: "manual", triggerKey: key, context: {}, evidence: {}, now: Date.now() });
  for (let round = 2; round <= maxRepairRounds + 1; round++) {
    store.createRepairSubmission({
      id: "repair-" + key + "-" + round, runId: run.id, round, triggerSource: "manual", triggerKey: "repair-" + key + "-" + round,
      context: {}, evidence: {}, now: Date.now(),
    });
  }
  store.blockForRoundLimit(store.getRun(run.id)!);
  return { taskId: "t-" + name, runId: run.id, bindingId: binding.id, sessionId: worker };
}

const rebind = (spent: ReturnType<typeof spentRun>) => {
  const result = workflows.createBinding({
    workflowVersionId: versionOf(NEW).id, sessionId: spent.sessionId, triggerMode: "manual", deliveryMode: "preview",
    replaceBindingId: spent.bindingId,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
};

const roundOf = (runId: string): number => workflows.runs().find((r) => r.id === runId)!.round;

type Item = Record<string, unknown> & {
  taskId: string; state: string;
  run?: Record<string, any>; workflow?: Record<string, any>; history?: Record<string, any>;
};
const itemOf = async (h: Home, taskId: string): Promise<Item> => {
  const res = await app.request("/dispatch/inbox?session=" + h.sessionId, { headers });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { items: Item[] };
  return body.items.find((i) => i.taskId === taskId)!;
};

test("after a rebind the card names the new workflow, waiting to start, and the old run is one history line", async () => {
  const h = await homeIn("rebind");
  const spent = spentRun("rebind", h.repo);
  const before = await itemOf(h, spent.taskId);
  assert.equal(before.run?.status, "blocked");
  assert.deepEqual(before.run?.rounds, { used: 2, allowed: 1, left: 0, spent: true, actionable: true });

  rebind(spent);
  const item = await itemOf(h, spent.taskId);
  assert.doesNotThrow(() => HomeDispatchInboxItemSchema.parse(item));
  assert.equal(item.run, undefined, "the replaced run never decides the card");
  assert.equal(item.state, "running", "a workflow waiting to start does not need the operator");
  assert.deepEqual([item.workflow?.slug, item.workflow?.state], [workflowSlug(NEW.definition.name), "waiting"]);
  assert.equal(item.history?.outcome, "replaced");
  assert.equal(item.history?.slug, workflowSlug(OLD.definition.name));
  assert.equal(item.history?.round, 2);
  assert.equal(store.runEndedReason(spent.runId), "replaced");
});

test("a plain unbind records no reason, and the old run keeps reading as cancelled", async () => {
  const h = await homeIn("unbind");
  const spent = spentRun("unbind", h.repo);
  assert.equal(workflows.archiveBinding(spent.bindingId).ok, true);
  assert.equal(store.runEndedReason(spent.runId), null);
  const item = await itemOf(h, spent.taskId);
  assert.equal(item.run?.status, "cancelled");
  assert.equal(item.history, undefined);
});

test("with headless mode off the card is what it always was, and the reason is still recorded", async () => {
  const h = await homeIn("off");
  const spent = spentRun("off", h.repo);
  setHeadless(false);
  rebind(spent);
  // The routes answer 404 with the flag off, but `mctl` and the banner still build the inbox.
  const { testRouterForManager } = await import("./helpers/workflow-engine-router.ts");
  const inbox = buildInbox({ registry, workflows, workflowRouter: testRouterForManager(workflows, registry) }, { caller: { surface: "home-session", sessionId: h.sessionId, repoRoot: h.repo }, sessionId: h.sessionId, allRepos: false });
  const item = inbox.items.find((i) => i.taskId === spent.taskId) as unknown as Item;
  assert.equal(item.run?.status, "cancelled");
  assert.equal(item.run?.rounds, undefined);
  assert.equal(item.workflow, undefined);
  assert.equal(item.history, undefined);
  assert.equal(store.runEndedReason(spent.runId), "replaced");
});

test("once the new workflow's run starts the card shows its progress, and the history line stays", async () => {
  const h = await homeIn("started");
  const spent = spentRun("started", h.repo);
  rebind(spent);
  const binding = store.activeBindingForNote(noteKeyFor(registry.getSession(spent.sessionId)!))!;
  const key = randomUUID();
  const { run } = store.createInitialSubmission({
    id: key, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: key, now: Date.now(),
  }, { id: "submission-" + key, triggerSource: "manual", triggerKey: key, context: {}, evidence: {}, now: Date.now() });
  const item = await itemOf(h, spent.taskId);
  assert.equal(item.workflow, undefined, "a started workflow is no longer waiting");
  assert.equal(item.run?.slug, workflowSlug(NEW.definition.name));
  assert.equal(item.run?.rounds.used, roundOf(run.id));
  assert.equal(item.run?.rounds.spent, false);
  assert.equal(item.history?.outcome, "replaced");
});

test("the history line leaves with the task", async () => {
  const h = await homeIn("finished");
  const spent = spentRun("finished", h.repo);
  rebind(spent);
  assert.equal((await itemOf(h, spent.taskId)).history?.outcome, "replaced");
  const task = registry.listTasks().find((t) => t.id === spent.taskId)!;
  registry.upsertTask({ ...task, status: "done", completedAt: Date.now(), updatedAt: Date.now() });
  const item = await itemOf(h, spent.taskId);
  assert.equal(item.state, "ready");
  assert.equal(item.history, undefined);
});

test("a run that ended on its own reads as completed, failed or cancelled, and the check results ride along", async () => {
  for (const [status, phase] of [["completed", "complete"], ["failed", "failed"]] as const) {
    const h = await homeIn("ended-" + status);
    const spent = spentRun("ended-" + status, h.repo);
    store.setRunState(spent.runId, status, phase as never, null);
    assert.equal(workflows.archiveBinding(spent.bindingId).ok, true);
    workflows.createBinding({ workflowVersionId: versionOf(NEW).id, sessionId: spent.sessionId, triggerMode: "manual", deliveryMode: "preview" });
    const item = await itemOf(h, spent.taskId);
    assert.equal(item.history?.outcome, status);
    assert.deepEqual(item.history?.checks, []);
    assert.equal(item.workflow?.state, "waiting");
  }
});

test("a run that was cancelled before the reason was recorded keeps its plain status", async () => {
  const h = await homeIn("legacy");
  const spent = spentRun("legacy", h.repo);
  // As a daemon before this change ended it: cancelled, with no reason column written.
  assert.equal(workflows.archiveBinding(spent.bindingId).ok, true);
  workflows.createBinding({ workflowVersionId: versionOf(NEW).id, sessionId: spent.sessionId, triggerMode: "manual", deliveryMode: "preview" });
  const item = await itemOf(h, spent.taskId);
  assert.equal(item.history?.outcome, "cancelled", "no reason is guessed");
});

test("a spent run's figures are the dashboard's, and only a runnable fix makes them actionable", async () => {
  const h = await homeIn("figures");
  const spent = spentRun("figures", h.repo, 3);
  const { rounds } = (await itemOf(h, spent.taskId)).run!;
  assert.equal(roundOf(spent.runId), 4);
  assert.deepEqual(rounds, { used: 4, allowed: 3, left: 0, spent: true, actionable: true });
});

test("unbinding a replacement that never started does not bring the replaced run back as the main card", async () => {
  const h = await homeIn("unbind-replacement");
  const spent = spentRun("unbind-replacement", h.repo);
  rebind(spent);
  const replacement = store.activeBindingForNote(noteKeyFor(registry.getSession(spent.sessionId)!))!;
  assert.equal(workflows.archiveBinding(replacement.id).ok, true);
  const item = await itemOf(h, spent.taskId);
  assert.equal(item.run, undefined, "the replaced run is over for good");
  assert.equal(item.history?.outcome, "replaced");
  assert.equal(item.state, "running");
});

test("a finished task shows no history even while its replacement run is still open", async () => {
  const h = await homeIn("done-open");
  const spent = spentRun("done-open", h.repo);
  rebind(spent);
  const binding = store.activeBindingForNote(noteKeyFor(registry.getSession(spent.sessionId)!))!;
  const key = randomUUID();
  store.createInitialSubmission({
    id: key, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: key, now: Date.now(),
  }, { id: "submission-" + key, triggerSource: "manual", triggerKey: key, context: {}, evidence: {}, now: Date.now() });
  assert.equal((await itemOf(h, spent.taskId)).history?.outcome, "replaced");
  const task = registry.listTasks().find((t) => t.id === spent.taskId)!;
  registry.upsertTask({ ...task, status: "done", completedAt: Date.now(), updatedAt: Date.now() });
  const item = await itemOf(h, spent.taskId);
  assert.equal(item.state, "running", "its open run still keeps the task in the list");
  assert.equal(item.history, undefined);
});

test("a check that ran and failed is reported failed in the history, not passed", async () => {
  const h = await homeIn("failed-check");
  const spent = spentRun("failed-check", h.repo);
  const d = openDb();
  const submission = d.prepare("SELECT id FROM workflow_submissions WHERE run_id = ? ORDER BY rowid DESC").get(spent.runId) as { id: string };
  const columns = d.prepare("PRAGMA table_info(workflow_node_attempts)").all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>;
  const row: Record<string, string | number> = {};
  for (const c of columns) if (c.notnull === 1 && c.dflt_value === null) row[c.name] = /INT|REAL/i.test(c.type) ? 1 : "x";
  Object.assign(row, { id: "attempt-fail", submission_id: submission.id, node_id: "lint", state: "completed", verdict_json: JSON.stringify({ verdict: "fail" }) });
  d.prepare("INSERT INTO workflow_node_attempts (" + Object.keys(row).join(", ") + ") VALUES (" + Object.keys(row).map(() => "?").join(", ") + ")").run(...Object.values(row));
  rebind(spent);
  const item = await itemOf(h, spent.taskId);
  assert.deepEqual(item.history?.checks, [{ name: "lint", state: "failed" }]);
});

test("with headless mode off a completed check that failed still reads as passed, as it always did", async () => {
  const h = await homeIn("failed-check-off");
  const spent = spentRun("failed-check-off", h.repo);
  const d = openDb();
  const submission = d.prepare("SELECT id FROM workflow_submissions WHERE run_id = ? ORDER BY rowid DESC").get(spent.runId) as { id: string };
  const columns = d.prepare("PRAGMA table_info(workflow_node_attempts)").all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>;
  const row: Record<string, string | number> = {};
  for (const c of columns) if (c.notnull === 1 && c.dflt_value === null) row[c.name] = /INT|REAL/i.test(c.type) ? 1 : "x";
  Object.assign(row, { id: "attempt-fail-off", submission_id: submission.id, node_id: "lint", state: "completed", verdict_json: JSON.stringify({ verdict: "fail" }) });
  d.prepare("INSERT INTO workflow_node_attempts (" + Object.keys(row).join(", ") + ") VALUES (" + Object.keys(row).map(() => "?").join(", ") + ")").run(...Object.values(row));
  setHeadless(false);
  const { testRouterForManager } = await import("./helpers/workflow-engine-router.ts");
  const inbox = buildInbox({ registry, workflows, workflowRouter: testRouterForManager(workflows, registry) }, { caller: { surface: "home-session", sessionId: h.sessionId, repoRoot: h.repo }, sessionId: h.sessionId, allRepos: false });
  const item = inbox.items.find((i) => i.taskId === spent.taskId) as unknown as Item;
  assert.deepEqual(item.run?.checks, [{ name: "lint", state: "passed" }]);
});
