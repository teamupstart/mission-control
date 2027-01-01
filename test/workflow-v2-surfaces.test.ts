import { BUILTIN_WORKFLOW_DEFAULTS } from "../src/shared/task.ts";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";
import type { HomeDispatchDeps } from "../src/server/home-dispatch/stub.ts";
import type { ScheduleTemplate } from "../src/shared/schedules.ts";
import type { WorkflowRunSummary } from "../src/shared/workflow.ts";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";
import { routed } from "./helpers/workflow-v2-router.ts";
import { OPEN_PR } from "./helpers/workflow-v2-steps.ts";
import { boundV2, taskOfV2 } from "./helpers/workflow-v2-trouble.ts";
import { tempDir } from "./temp-root.mjs";

// The places outside the dashboard that show or start a workflow, on a real V2 run: Claude Code
// dispatch and `mctl`, the tools agents use, missions, repository setup, a changed request,
// telemetry, achievements and away alerts.

const home = tempDir("mission-workflow-v2-surfaces-");
process.env.MISSION_HOME = home;
const { closeDb, listTasks, openDb } = await import("../src/server/db.ts");
const { EDITABLE_INTENT_FLAG_ID, WORKFLOWS_V2_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { publishedWorkflows } = await import("../src/server/home-dispatch/options.ts");
const { workflowsCatalog } = await import("../src/server/home-dispatch/catalog.ts");
const { buildInbox } = await import("../src/server/home-dispatch/inbox.ts");
const { workflowBandList } = await import("../src/server/home-dispatch/workflow-band.ts");
const { v2BandView } = await import("../src/server/home-dispatch/workflow-v2.ts");
const { liveRunWatchFacts, projectRunWatch } = await import("../src/server/home-dispatch/run-watch.ts");
const { renderEvent } = await import("../src/cli/run-watch.ts");
const { HomeDispatchWorkflowBandViewSchema } = await import("../src/shared/home-dispatch-workflow-band.ts");
const { registerWorkflowMcpRoutes } = await import("../src/server/workflows/mcp.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
const { SCOUT_SUBMISSION_CREDENTIAL_HEADER, sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
const { localWorkflowProblem } = await import("../src/server/plans/publication.ts");
const { HARNESS_LAUNCHED_TASK_KINDS } = await import("../src/shared/task.ts");
const { repoSetupWorkflowId } = await import("../src/server/repo-setup/task.ts");
const { NO_MISTAKES_REVIEW_WORKFLOW_ID } = await import("../src/shared/builtin-workflow.ts");
const { fileIntentProposal } = await import("../src/server/intent/proposals.ts");
const { authoredWorkflowRan } = await import("../src/server/achievements/sources/record-queries.ts");
const { MANUAL_DISPATCH_TASK_CREATE, TaskManager } = await import("../src/server/tasks.ts");
const { ScheduleManager } = await import("../src/server/schedules/manager.ts");
const { setTelemetryConfig } = await import("../src/server/telemetry/config.ts");
const { registerBuiltinTelemetry } = await import("../src/server/telemetry/service.ts");
const { detectAlerts } = await import("../src/shared/alerts.ts");
const { seedTelemetryWorkflow } = await import("./helpers/workflow-telemetry.ts");
const { seedGoal } = await import("./helpers/goal-seed.ts");

registerBuiltinTelemetry();
after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const preview = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled });

async function surfaces(f: V2Fixture) {
  const { router, v1 } = await routed(f);
  const deps = { registry: f.registry, workflows: v1, workflowRouter: router } as unknown as HomeDispatchDeps;
  return { deps, router, v1 };
}

/** The session changes something and submits again. */
async function again(f: V2Fixture) {
  writeFileSync(join(f.repo, "app.txt"), `${readFileSync(join(f.repo, "app.txt"), "utf8")}more\n`);
  f.hook("Stop");
  return f.submit();
}

/** A run whose judge has sent the work back once, with a task for its session. */
async function sentBack() {
  const f = await boundV2();
  f.registry.upsertTask({ ...taskOfV2(f, f.session().id), workflowId: f.workflow.workflowId, title: "Fix the parser" });
  await f.submit();
  f.judges.fail("Ann");
  // The findings reach the session.
  await f.pass();
  return f;
}

// ---- Claude Code dispatch and mctl ----

test("a V1 and a V2 workflow of one name are told apart, and V2's is offered only while the preview is on", async () => {
  const f = await createV2Fixture();
  seedTelemetryWorkflow("Twin");
  const v2 = f.publish([["Ann"]], "Twin");
  const { deps } = await surfaces(f);
  const twins = () => publishedWorkflows(deps).filter((workflow) => workflow.name.startsWith("Twin"));
  const catalog = (ledger = {}) => workflowsCatalog({ workflows: twins(), configured: {}, builtinDefaults: BUILTIN_WORKFLOW_DEFAULTS.v1, planStorage: "repository" }, ledger).workflows
    .map(({ id, name, slug }) => ({ id, name, slug }));
  try {
    assert.deepEqual(catalog(), [{ id: "Twin", name: "Twin", slug: "twin" }, { id: v2.workflowId, name: "Twin (V2)", slug: "twin-v2" }]);
    preview(false);
    assert.deepEqual(catalog(), [{ id: "Twin", name: "Twin", slug: "twin" }]);
    // Tasks go on using what a kind of task is set to, so it keeps its name in lists.
    patchWorkflowPolicy({ kindWorkflowDefaults: { ship: v2.workflowId } });
    assert.deepEqual(catalog().map((workflow) => workflow.slug), ["twin", "twin-v2"]);
  } finally {
    patchWorkflowPolicy({ kindWorkflowDefaults: { ship: undefined } } as never);
    preview(true);
  }
});

test("the inbox, the workflow band and mctl's watch draw a V2 run in V2's words", async () => {
  const f = await sentBack();
  const { deps, router } = await surfaces(f);
  const run = f.run();

  const inbox = buildInbox(deps, { caller: { surface: "cli", sessionId: null, repoRoot: f.repo }, sessionId: null, allRepos: true } as never);
  const item = inbox.items.find((candidate) => candidate.taskId === "task-1")!;
  assert.equal(item.run?.phase, "Fixing round 1");
  assert.match(item.run!.slug!, /-v2$/);
  assert.deepEqual(item.run?.stages, [{ name: "Stage 1", tone: "failed", members: [{ name: "Ann", kind: "reviewer", tone: "failed" }] }]);

  const band = workflowBandList(router.runs(), f.registry.sessionList(), router.bindingSummaries(), 3, () => true);
  assert.deepEqual(band.runs.map((row) => [row.label, row.workflowName.endsWith("(V2)")]), [["Fixing round 1", true]]);
  const view = v2BandView(router.runDetails(run.id)!, undefined, Date.now());
  assert.equal(HomeDispatchWorkflowBandViewSchema.safeParse(view).success, true);
  assert.deepEqual(view.stages?.map((stage) => [stage.tone, stage.rows.map((row) => row.title)]), [["failed", ["Ann"]]]);

  const events = projectRunWatch(liveRunWatchFacts(deps, "task-1")!);
  const workflow = events.filter((event) => event.kind === "workflow").at(-1)!;
  const plain = new Proxy({}, { get: () => (text: string) => text }) as Parameters<typeof renderEvent>[2];
  assert.match(renderEvent(workflow, "Fix the parser", plain), /\(V2\).*Fixing round 1/);
});

test("the router reads a run's judges and Commands from either engine, and a stopped run's judge has failed", async () => {
  const f = await createV2Fixture({ stages: [["Ann"], ["Ben"]] });
  const { router } = await surfaces(f);
  f.bind();
  await f.submit();
  const run = f.run();
  const judges = () => router.runRows(run.id).reviewers.map(({ name, state }) => [name, state]);
  assert.deepEqual(judges(), [["Ann", "running"], ["Ben", "queued"]]);

  router.cancel(run.id, "stop-it");
  assert.equal(f.run().state, "stopped");
  assert.deepEqual(judges(), [["Ann", "failed"], ["Ben", "queued"]], "it isn't running any more, and it never passed");
  const [ann] = router.runRows(run.id).reviewers;
  assert.equal(ann!.endedAt, f.run().endedAt);

  const row = (now: number) => v2BandView(router.runDetails(run.id)!, undefined, now).stages![0]!.rows[0]!;
  assert.deepEqual([row(Date.now()).tone, row(Date.now()).meta.startsWith("stopped")], ["stopped", true]);
  assert.equal(row(Date.now() + 3_600_000).meta, row(Date.now()).meta, "its time stands still");

  seedTelemetryWorkflow("rows");
  assert.deepEqual(router.runRows("r-rows"), router.v1.runRows!("r-rows"));
});

test("a member that didn't run isn't listed as passed, and an earlier round keeps the result it had", async () => {
  const f = await createV2Fixture({ stages: [["Ann", "Ben"], [{ id: "test", kind: "check", slot: "test" }]] });
  const { router } = await surfaces(f);
  f.setCommand("test", ["/bin/sh", "-c", "exit 0"]);
  f.bind();
  await f.submit();
  f.judges.fail("Ann");
  f.judges.pass("Ben");
  await f.pass();
  assert.deepEqual(router.runRows(f.run().id).checks, [{ name: "Test Command", state: "pending" }]);
  await again(f);
  for (const name of ["Test Command", "Ann"]) {
    f.v2.run.setMember(f.run(), Object.entries(f.run().members).find(([, member]) => member.name === name)![0], false);
  }
  await f.settled();
  assert.equal(f.run().state, "finished");

  assert.deepEqual(router.runRows(f.run().id).reviewers.map(({ name, state }) => [name, state]), [["Ben", "passed"]], "Ben's pass still stood");
  assert.deepEqual(router.runRows(f.run().id).checks, []);
  const said = (round: number) => v2BandView(router.runDetails(f.run().id)!, round, Date.now()).stages!.flatMap((stage) => stage.rows.map((row) => [row.tone, row.meta.split(" · ")[0]]));
  assert.deepEqual(said(1), [["failed", "failed"], ["passed", "passed"], ["waiting", "not started"]]);
  assert.deepEqual(said(2).map(([tone]) => tone), ["skipped", "skipped", "skipped"]);
});

test("a judge that couldn't run has failed in the inbox, and says why", async () => {
  const f = await createV2Fixture({ stages: [["Ann", "Ben"]] });
  const { router } = await surfaces(f);
  f.bind();
  await f.submit();
  f.judges.answer("Ann", { is: "skipped", note: "It couldn't run: timed out", unavailable: true });
  f.judges.pass("Ben");
  await f.settled();
  assert.deepEqual(router.runRows(f.run().id).reviewers.map(({ name, state, failure }) => [name, state, failure?.class ?? null]),
    [["Ann", "failed", "timeout"], ["Ben", "passed", null]]);
});

// ---- the tools agents use ----

async function tools(f: V2Fixture) {
  const { v1 } = await surfaces(f);
  const release = maintainScoutSessionCredentials(f.registry);
  const app = new Hono();
  registerWorkflowMcpRoutes(app, f.registry, () => v1, () => f.library, () => f.reviews, () => f.v2);
  const as = (sessionId: string) => async (path: string, body: object) => {
    const credential = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(sessionId)}`), "utf8").trim();
    const response = await app.request(`http://localhost/mcp/workflows/${path}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-harness-token": ensureToken(), [SCOUT_SUBMISSION_CREDENTIAL_HEADER]: credential },
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { as, release };
}

test("list_workflow_runs lists a session's own V2 runs, and every page of both engines for one that may look", async () => {
  const f = await sentBack();
  f.registry.applyDiscovery([f.discovered(), f.discovered({ syntheticId: "other", agentSessionId: "native-other", tty: "ttys-other", pid: 9, name: "other" })]);
  const { as, release } = await tools(f);
  try {
    const own = await as(f.session().id)("list", {});
    assert.deepEqual(own.body.items.map((run: WorkflowRunSummary) => [run.id, run.engine, run.label]), [[f.run().id, "v2", "Fixing round 1"]]);
    assert.deepEqual((await as("other")("list", {})).body.items, []);
    assert.equal((await as("other")("read", { runId: f.run().id })).status, 403);

    for (const id of ["one", "two"]) seedTelemetryWorkflow(`list-${id}`);
    openDb().exec("UPDATE workflow_runs SET updated_at = 4000000000000 WHERE id = 'r-list-one'");
    openDb().exec("UPDATE workflow_runs SET updated_at = 1000 WHERE id = 'r-list-two'");
    f.registry.setSessionControlEnabled("other", true);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await as("other")("list", { limit: 1, ...(cursor ? { cursor } : {}) });
      assert.equal(page.body.items.length, 1);
      seen.push(page.body.items[0].id);
      cursor = page.body.nextCursor;
    } while (cursor);
    assert.equal(new Set(seen).size, seen.length, "no run twice");
    assert.deepEqual(seen.filter((id) => [f.run().id, "r-list-one", "r-list-two"].includes(id)), ["r-list-one", f.run().id, "r-list-two"]);

    const filtered = await as("other")("list", { workflowId: f.workflow.workflowId, status: "waiting_for_action", session: f.noteKey });
    assert.deepEqual(filtered.body.items.map((run: WorkflowRunSummary) => run.id), [f.run().id]);
    assert.deepEqual((await as("other")("list", { workflowId: f.workflow.workflowId, status: "completed" })).body.items, []);
  } finally {
    release();
  }
});

test("trigger_workflow_action says that a V2 run doesn't need it, and changes nothing", async () => {
  const f = await sentBack();
  f.registry.applyDiscovery([f.discovered(), f.discovered({ syntheticId: "other", agentSessionId: "native-other", tty: "ttys-other", pid: 9, name: "other" })]);
  const { as, release } = await tools(f);
  try {
    const before = JSON.stringify(f.run());
    const act = as(f.session().id);
    for (const request of [
      { action: "cancel", runId: f.run().id, parameters: { requestId: "r1" } },
      { action: "submit", bindingId: f.run().bindingId, parameters: { requestId: "r2" } },
      { action: "start-review", sessionId: f.session().id, parameters: { requestId: "r3" } },
    ]) {
      const answer = await act("act", { request });
      assert.deepEqual([answer.status, answer.body.code], [409, "not_for_v2"], JSON.stringify(answer.body));
      assert.match(answer.body.error, /submit_work/);
    }
    assert.equal((await as("other")("act", { request: { action: "cancel", runId: f.run().id, parameters: { requestId: "r4" } } })).status, 403);
    assert.equal(JSON.stringify(f.run()), before);
  } finally {
    release();
  }
});

// ---- missions and repository setup ----

const MISSION = { name: "Nightly", expression: "0 9 * * *", timezone: "UTC", overlapPolicy: "skip-active", missedPolicy: "coalesce-latest", completionPolicy: "manual" } as const;

test("a mission with a V2 workflow runs on schedule and is reviewed, and one with an unknown workflow isn't saved", async () => {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  const { router } = await surfaces(f);
  let now = Date.parse("2026-07-23T08:00:00Z");
  const missions = new ScheduleManager({
    tasks: new TaskManager(f.registry), now: () => now, log: () => {},
    resolveRepoRoot: async (path: string) => ({ ok: true as const, repoRoot: path }),
    workflowExists: (id) => router.facts(id) !== null,
  });
  const template: ScheduleTemplate = {
    title: "Sweep", intent: "Sweep the inbox.", repoRoot: f.repo, kind: "ship", agent: "claude", priority: null, labels: [], model: null, effort: null, workflowId: "gone",
  };
  const refused = await missions.create({ ...MISSION, template });
  assert.deepEqual(refused.ok ? null : refused.error, { field: "workflowId", message: "There is no workflow with this id. Choose one from the Library, or None." });
  assert.equal((await missions.previewDefinition({ ...MISSION, template })).ok, false);

  const saved = await missions.create({ ...MISSION, template: { ...template, workflowId: f.workflow.workflowId } });
  assert.ok(saved.ok);
  now = Date.parse("2026-07-23T09:00:05Z");
  await missions.tick();
  const [task] = listTasks().filter((candidate) => candidate.scheduleId === saved.schedule.id);
  assert.equal(task?.workflowId, f.workflow.workflowId);

  f.registry.upsertTask({ ...f.registry.getTask(task!.id)!, status: "running", sessionId: f.session().id, worktreePath: f.repo });
  await f.settled();
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  await f.submit();
  f.judges.pass("Ann");
  await f.settled();
  assert.deepEqual([f.run().state, f.run().result], ["finished", "passed"]);

  // Its workflow went away later. The mission can still be edited, and keeps it until you choose another.
  openDb().prepare("UPDATE workflow_versions SET workflow_id = 'moved' WHERE workflow_id = ?").run(f.workflow.workflowId);
  openDb().prepare("DELETE FROM workflow_definitions WHERE id = ?").run(f.workflow.workflowId);
  const edited = await missions.update(saved.schedule.id, { ...MISSION, name: "Every night", template: { ...template, workflowId: f.workflow.workflowId } });
  assert.equal(edited.ok, true);
});

test("every kind of task takes a V2 workflow, queued ones too: it is bound when it starts, and reviewed", async () => {
  const cases = [...HARNESS_LAUNCHED_TASK_KINDS.map((kind) => ({ kind, planStorage: undefined })), { kind: "plan" as const, planStorage: "local" as const }];
  try {
    for (const { kind, planStorage } of cases) {
      const name = `${planStorage ?? ""} ${kind}`.trim();
      const f = await createV2Fixture({ stages: [["Ann"]] });
      const { router } = await surfaces(f);
      const { workflowId } = f.workflow;
      patchWorkflowPolicy({ kindWorkflowDefaults: { [kind]: workflowId } } as never);
      const tasks = new TaskManager(f.registry);
      Object.assign(tasks, { dispatcher: { dispatch: async () => {} } });
      // A kind's default is a row in Settings. A local plan's is built in, so there it is named.
      const queued = tasks.create({
        repoRoot: f.repo, title: `A ${name}`, intent: "Do it.", kind, agent: "claude", backlog: kind !== "chat", ...(planStorage ? { planStorage, workflowId } : {}),
      }, undefined, MANUAL_DISPATCH_TASK_CREATE);
      // A chat is never queued by hand.
      if (kind !== "chat") assert.equal(queued.status, "backlog", name);
      assert.equal(queued.workflowId, workflowId, name);
      assert.equal(router.launchBlock(workflowId, { agent: "claude", repoRoot: f.repo }), null, name);
      if (planStorage) assert.equal(localWorkflowProblem(workflowId, router.localPlanStore({ workflowId })), null);

      f.registry.upsertTask({ ...f.registry.getTask(queued.id)!, status: "running", sessionId: f.session().id, worktreePath: f.repo });
      await f.settled();
      assert.equal(router.ownership(f.noteKey)?.engine, "v2", name);
      await f.submit();
      f.judges.pass("Ann");
      await f.settled();
      assert.deepEqual([f.run().state, f.run().result], ["finished", "passed"], name);
    }
  } finally {
    patchWorkflowPolicy({ kindWorkflowDefaults: {} } as never);
  }
});

test("repository setup takes a V2 workflow that opens the pull request, and the built-in one otherwise", async () => {
  const f = await createV2Fixture({ stages: [["Ann"], [OPEN_PR]] });
  const { router } = await surfaces(f);
  const without = f.publish([["Ann"]], "Only judges");
  try {
    patchWorkflowPolicy({ kindWorkflowDefaults: { ship: f.workflow.workflowId } });
    assert.equal(repoSetupWorkflowId(router), f.workflow.workflowId);
    patchWorkflowPolicy({ kindWorkflowDefaults: { ship: without.workflowId } });
    assert.equal(repoSetupWorkflowId(router), NO_MISTAKES_REVIEW_WORKFLOW_ID);
  } finally {
    patchWorkflowPolicy({ kindWorkflowDefaults: {} } as never);
  }
});

// ---- a changed request ----

test("a card about a changed request says it applies from the next round, and a V2 run has nothing to apply", async () => {
  const f = await sentBack();
  const { router } = await surfaces(f);
  applyFeatureFlagIntent({ kind: "flag", id: EDITABLE_INTENT_FLAG_ID, enabled: true });
  f.registry.captureAcceptedPrompt(f.session().id, "Fix the parser", undefined as never, Date.now());
  seedGoal(f.registry, f.session().id, {
    objective: "Fix the parser", text: "Fix the parser", focus: "Fix the parser", relationship: "initial", rationale: "First",
    objectiveVersion: 1, resolvedPromptRevision: 1, pendingPrompts: [], source: "model",
  }, 3);
  const goal = f.registry.getGoal(f.session().id)!;
  const filed = fileIntentProposal(f.registry, f.reviews, {
    sessionId: f.session().id, source: "session", proposed: "Rewrite the parser", instruction: "It is past repair.", objectiveVersion: goal.objectiveVersion,
  });
  assert.equal(filed.kind, "filed");
  assert.equal(f.registry.getReview((filed as { reviewId: string }).reviewId)?.intentProposal?.appliesNextRound, true);
  const [run] = router.liveIntentRuns(f.session().id, f.noteKey, goal);
  assert.deepEqual([run?.runId, run?.engine, run?.canApply, run?.behind], [f.run().id, "v2", false, false]);
});

// ---- telemetry, achievements and alerts ----

const reported = (name: string, runId: string) => (openDb().prepare(
  "SELECT facts_json AS facts FROM telemetry_journal WHERE name = ? AND json_extract(refs_json, '$.run_id') = ? ORDER BY seq",
).all(`mission.workflow.${name}`, runId) as Array<{ facts: string }>).map((row) => JSON.parse(row.facts) as Record<string, unknown>);

test("V2 reports its runs, rounds, reviews and findings as V2, once each, also after a restart", async () => {
  assert.equal(setTelemetryConfig({ enabled: true, user: { enabled: false }, product: { enabled: false } } as never).ok, true);
  try {
    const f = await sentBack();
    await f.restart();
    await again(f);
    f.judges.pass("Ann");
    await f.settled();
    await f.restart();
    await f.pass();
    const id = f.run().id;
    assert.equal(f.run().state, "finished");
    assert.deepEqual(reported("submission", id).map((facts) => [facts.engine, facts.round, facts.repair_round, facts.trigger]),
      [["v2", 1, false, "automatic"], ["v2", 2, true, "automatic"]]);
    assert.deepEqual(reported("review.finished", id).map((facts) => [facts.engine, facts.verdict]), [["v2", "fail"], ["v2", "pass"]]);
    assert.deepEqual(reported("finding", id).map((facts) => [facts.engine, facts.category]), [["v2", "unknown"]]);
    const runs = reported("run", id);
    assert.ok(runs.every((facts) => facts.engine === "v2" && facts.workflow === "custom"));
    assert.deepEqual([runs[0]!.observation, runs.at(-1)!.observation, runs.at(-1)!.status], ["started", "finished", "completed"]);
    assert.equal(runs.filter((facts) => facts.observation === "finished").length, 1);
    seedTelemetryWorkflow("engine-v1");
    assert.equal(reported("submission", "r-engine-v1")[0]!.engine, "v1");
  } finally {
    setTelemetryConfig({ enabled: false } as never);
  }
});

test("Workflow author counts a V2 run that finished, and not one that was stopped", async () => {
  const f = await boundV2();
  assert.equal(authoredWorkflowRan(openDb()), false);
  await f.submit();
  f.v2.cancel(f.run().id);
  await f.settled();
  assert.equal(authoredWorkflowRan(openDb()), false);
  f.v2.run.startRound(f.store.bindings.get(f.run().bindingId)!, "operator", "Again.");
  await f.settled();
  f.judges.pass("Ann");
  await f.settled();
  assert.equal(authoredWorkflowRan(openDb()), true);
});

test("away alerts: a judge that keeps failing is named once two rounds fail, and a finished run is told in V2's words", async () => {
  const f = await sentBack();
  const { router } = await surfaces(f);
  assert.deepEqual(router.repeatOffenders(), []);
  await again(f);
  f.judges.fail("Ann");
  await f.pass();
  const [offender] = router.repeatOffenders();
  assert.deepEqual([offender?.personaName, offender?.rounds, offender?.round, offender?.runId], ["Ann", 2, 2, f.run().id]);

  const scope = () => ({ sessions: [], reviews: [], tasks: [], workflowRuns: router.runs(), workflowRepeatOffenders: router.repeatOffenders() }) as unknown as Parameters<typeof detectAlerts>[0];
  const during = scope();
  const repeat = detectAlerts({ ...during, workflowRepeatOffenders: [] }, during).find((alert) => alert.kind === "workflow-repeat");
  assert.match(repeat!.body, /\(V2\) is on round 2 of 3/);
  await again(f);
  f.judges.pass("Ann");
  await f.settled();
  assert.deepEqual(router.repeatOffenders(), []);
  const done = detectAlerts(during, scope()).find((alert) => alert.kind === "workflow")!;
  assert.match(done.title, /\(V2\) finished$/);
  assert.equal(done.body, "Passed");
});
