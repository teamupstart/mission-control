import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { v2TwinOf } from "../src/shared/builtin-workflow.ts";
import type { TaskKind } from "../src/shared/types.ts";
import type { WorkflowConfig } from "../src/shared/workflow.ts";
import { movesToV2 } from "../src/web/components/DefaultEngineCard.tsx";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";
import { routed } from "./helpers/workflow-v2-router.ts";
import { tempDir } from "./temp-root.mjs";

// The switch in Settings > Workflows: V1 is the default for everyone, and V2 takes two steps, the
// preview flag and then this choice. Phase 8 of docs/plans/workflows-v2.

const home = tempDir("mission-workflow-v2-default-");
process.env.MISSION_HOME = home;
const { closeDb, getAppConfig, openDb } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { FEATURE_FLAGS, WORKFLOWS_V2_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { applyFeatureFlagIntent, featureEnabled, reloadFeatureFlags } = await import("../src/server/feature-flags/index.ts");
const { getWorkflowPolicy, patchWorkflowPolicy, resolveTaskWorkflowId, setWorkflowPolicy, v2ByDefault } = await import("../src/server/workflows/config.ts");
const { repoSetupWorkflowId } = await import("../src/server/repo-setup/task.ts");
const { BUILTIN_WORKFLOW_DEFAULTS, HARNESS_LAUNCHED_TASK_KINDS } = await import("../src/shared/task.ts");
const { NO_MISTAKES_REVIEW_WORKFLOW_ID: REVIEW } = await import("../src/shared/builtin-workflow.ts");
const { localWorkflowProblem } = await import("../src/server/plans/publication.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { SettingsBackupService } = await import("../src/server/settings-backups/service.ts");
const { SettingsBackupStore } = await import("../src/server/settings-backups/store.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const REVIEW_V2 = v2TwinOf(REVIEW)!;
const preview = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled });
/** As it is before anybody touched these settings, which is also how an upgrade finds them. */
beforeEach(() => {
  openDb().prepare("DELETE FROM app_config WHERE key IN (?, ?)").run(APP_CONFIG_ENTRIES.workflows.key, APP_CONFIG_ENTRIES.featureFlags.key);
  reloadFeatureFlags();
});
const stored = () => getAppConfig(APP_CONFIG_ENTRIES.workflows) as unknown as Record<string, unknown> | null;

async function dashboard(f: V2Fixture) {
  const { router, v1 } = await routed(f);
  const tasks = new TaskManager(f.registry);
  const queues = new QueueManager(f.registry);
  const app = buildApp({
    registry: f.registry, reviews: f.reviews, tasks, queues, personas: new PersonaManager(f.registry, f.workflows), workflows: v1, workflowRouter: router,
  });
  const send = (path: string, method: string, body?: object) => app.request(path, {
    method, headers: { host: "127.0.0.1:7317", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const config = async () => await (await send("/api/workflows/config", "GET")).json() as WorkflowConfig;
  return { router, tasks, queues, send, config };
}

const kinds = (storage: "repository" | "local" = "repository") =>
  Object.fromEntries(HARNESS_LAUNCHED_TASK_KINDS.map((kind) => [kind, resolveTaskWorkflowId(undefined, kind, storage)]));
const { v1, v2 } = BUILTIN_WORKFLOW_DEFAULTS;

test("V2 becomes the default only with the preview on and the choice made, for every kind of task", () => {
  const both = (engine: typeof v1) => ({ kinds: engine.kinds, localPlan: engine.localPlan, setup: engine.kinds.ship });
  const now = () => ({ kinds: kinds(), localPlan: kinds("local").plan, setup: repoSetupWorkflowId(undefined) });
  assert.deepEqual(now(), both(v1), "nothing done");
  preview(true);
  assert.deepEqual(now(), both(v1), "the preview alone");
  patchWorkflowPolicy({ useV2ByDefault: true });
  assert.deepEqual(now(), both(v2), "the preview and the choice");
  preview(false);
  assert.deepEqual(now(), both(v1), "the choice alone");
  preview(true);
  assert.deepEqual(now(), both(v2), "the choice is still there");
  patchWorkflowPolicy({ useV2ByDefault: false });
  assert.deepEqual(now(), both(v1), "back to V1");
  // Every kind that has a workflow has a V2 one, and the others have none on either side.
  for (const kind of HARNESS_LAUNCHED_TASK_KINDS) assert.equal(v2.kinds[kind], v1.kinds[kind] && v2TwinOf(v1.kinds[kind]));
});

test("a local plan can be launched with the default of either engine", () => {
  // As the dispatcher asks it, without a store of its own.
  for (const { localPlan } of [v1, v2]) assert.equal(localWorkflowProblem(localPlan), null, localPlan);
});

test("Enable all, which Alpha updates sends too, takes neither step", () => {
  assert.equal(FEATURE_FLAGS.find((flag) => flag.id === WORKFLOWS_V2_FLAG_ID)!.optIn, true);
  for (const intent of [{ kind: "master", enabled: true }, { kind: "master", enabled: true, enableDisabled: true }] as const) {
    applyFeatureFlagIntent(intent);
    assert.deepEqual([featureEnabled(WORKFLOWS_V2_FLAG_ID), v2ByDefault(), getWorkflowPolicy().useV2ByDefault], [false, false, undefined]);
  }
  // With the preview on by your own hand, Enable all still leaves the default alone.
  preview(true);
  applyFeatureFlagIntent({ kind: "master", enabled: true });
  assert.deepEqual([featureEnabled(WORKFLOWS_V2_FLAG_ID), v2ByDefault()], [true, false]);
});

test("a workflow you chose for a kind stays, and so does None", () => {
  preview(true);
  patchWorkflowPolicy({ useV2ByDefault: true, kindWorkflowDefaults: { ship: REVIEW, bugfix: null } });
  assert.deepEqual([kinds().ship, kinds().bugfix, kinds().document], [REVIEW, null, v2.kinds.document]);
  // Whatever its creator picks counts before either default.
  assert.deepEqual([resolveTaskWorkflowId(REVIEW, "document"), resolveTaskWorkflowId(null, "document")], [REVIEW, null]);
});

test("new tasks get the V2 workflow, and tasks that are already there keep theirs", async () => {
  const f = await createV2Fixture();
  const { tasks } = await dashboard(f);
  const create = (kind: TaskKind) => tasks.create({ repoRoot: f.repo, intent: `A ${kind}`, title: kind, kind, enabled: false, backlog: true });
  const before = create("ship");
  preview(true);
  patchWorkflowPolicy({ useV2ByDefault: true });
  // A chat can't wait in the backlog, and has no workflow by default on either engine.
  const filed = HARNESS_LAUNCHED_TASK_KINDS.filter((kind) => kind !== "chat");
  assert.deepEqual(filed.map((kind) => create(kind).workflowId), filed.map((kind) => v2.kinds[kind]));
  assert.equal(f.registry.getTask(before.id)!.workflowId, REVIEW);
});

test("a plan under a row of your own keeps that workflow's engine when its storage changes", async () => {
  const f = await createV2Fixture();
  const { tasks } = await dashboard(f);
  preview(true);
  for (const [row, engine, useV2ByDefault] of [[REVIEW, v1, true], [REVIEW_V2, v2, false]] as const) {
    patchWorkflowPolicy({ useV2ByDefault, kindWorkflowDefaults: { plan: row } });
    const plan = tasks.create({ repoRoot: f.repo, intent: "Plan it", title: "Plan it", kind: "plan", planStorage: "repository", enabled: false, backlog: true });
    assert.equal(plan.workflowId, row);
    const moved = await tasks.update(plan.id, { planStorage: "local" });
    assert.deepEqual([moved.error, moved.task?.workflowId], [undefined, engine.localPlan]);
    assert.equal((await tasks.update(plan.id, { planStorage: "repository" })).task?.workflowId, row);
  }
});

test("a save about something else stores no choice, and doesn't undo one", () => {
  preview(true);
  patchWorkflowPolicy({ skipPassedJudges: false });
  assert.equal(Object.hasOwn(stored()!, "useV2ByDefault"), false);
  // The older route replaces the whole policy.
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [] });
  assert.equal(Object.hasOwn(stored()!, "useV2ByDefault"), false);
  patchWorkflowPolicy({ useV2ByDefault: true });
  patchWorkflowPolicy({ skipPassedJudges: true });
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [] });
  assert.equal(stored()!.useV2ByDefault, true);
});

test("Settings can choose V2 only while the preview is on, and hears which workflows count", async () => {
  const f = await createV2Fixture();
  preview(false);
  const { send, config } = await dashboard(f);
  for (const [method, rest] of [["PATCH", {}], ["PUT", { liveEnabled: true, repoAllowlist: [] }]] as const) {
    const refused = await send("/api/workflows/config", method, { ...rest, useV2ByDefault: true });
    assert.match((await refused.json() as { error: string }).error, /Turn on the Workflows V2 preview/, method);
    assert.equal(refused.status >= 400, true);
  }
  assert.equal(getWorkflowPolicy().useV2ByDefault, undefined);
  preview(true);
  assert.deepEqual((await config()).builtinDefaults, v1);
  assert.equal((await send("/api/workflows/config", "PATCH", { useV2ByDefault: true })).status, 200);
  assert.deepEqual([(await config()).builtinDefaults, (await config()).useV2ByDefault], [v2, true]);
  // While the preview is off the choice waits, and it can be taken back.
  preview(false);
  assert.deepEqual((await config()).builtinDefaults, v1);
  assert.equal((await send("/api/workflows/config", "PATCH", { useV2ByDefault: false })).status, 200);
  assert.equal(getWorkflowPolicy().useV2ByDefault, false);
});

test("before you switch, Settings names what each kind has now and what it gets", () => {
  const workflows = [...Object.values(v1.kinds), v1.localPlan].flatMap((id) => id ? [id, v2TwinOf(id)!] : [])
    .map((id) => ({ id, name: id.split(":")[1]!, engine: id.includes("-v2:") ? "v2" as const : "v1" as const }));
  const mine = { id: "mine", name: "My review", engine: "v1" as const };
  const moves = (configured: Parameters<typeof movesToV2>[0]) =>
    movesToV2(configured, [...workflows, mine]).map(({ what, from, to }) => `${what}: ${from} > ${to}`);
  const all = moves({});
  assert.equal(all.length, Object.values(v1.kinds).filter(Boolean).length + 3);
  assert.deepEqual(all.slice(-3), [
    "Plans kept on this machine: local-plan-validation > local-plan-validation (V2)",
    "Repository setup: no-mistakes-review > no-mistakes-review (V2)",
    "Ship it: no-mistakes-review > no-mistakes-review (V2)",
  ]);
  assert.ok(all.some((line) => line === "Bugfix tasks: bug-fix-review > bug-fix-review (V2)"));
  const own = moves({ ship: "mine", bugfix: null });
  assert.equal(own.filter((line) => line.endsWith("> null")).length, 2);
  assert.ok(own.some((line) => line.includes(": My review > null")) && own.some((line) => line.includes(": None > null")));
});

// ---- Ship it ----

async function shipIt(f: V2Fixture, requestId = "ship-1") {
  const { send, queues, router } = await dashboard(f);
  f.registry.ensureQueue(f.session().id, 1);
  const press = (id = requestId) => send(`/api/sessions/${f.session().id}/workflow-review`, "POST", { requestId: id });
  return { press, queues, router };
}

test("Ship it runs the V2 review once V2 is the default, and starts it once", async () => {
  const f = await createV2Fixture();
  preview(true);
  patchWorkflowPolicy({ useV2ByDefault: true });
  writeFileSync(join(f.repo, "app.txt"), "two\n");
  const { press, queues, router } = await shipIt(f);
  const first = await press();
  assert.equal(first.status, 200, await first.clone().text());
  const started = await first.json() as { run: { id: string }; idempotent: boolean };
  assert.equal(started.idempotent, false);
  const run = f.run();
  assert.equal(run.id, started.run.id);
  assert.equal(f.v2.bindings()[0]!.triggerMode, "manual");
  assert.equal(router.bindingSummaries()[0]!.workflowId, REVIEW_V2);
  assert.equal(queues.get(f.session().id)?.wrapupAnswer, "workflow:no-mistakes-review");
  // The same press again, and another one while the review is going, start nothing.
  for (const id of ["ship-1", "ship-2"]) {
    const again = await (await press(id)).json() as typeof started;
    assert.deepEqual([again.run.id, again.idempotent], [run.id, true]);
  }
  await f.settled();
  // Nor does either of them once that review is over.
  f.v2.run.stopRun(run.id, "You stopped it.");
  for (const id of ["ship-1", "ship-2"]) assert.equal((await (await press(id)).json() as typeof started).run.id, run.id);
  assert.equal(f.store.allRuns().length, 1);
});

test("Ship it starts nothing when the default is no longer the one its dialog showed", async () => {
  const f = await createV2Fixture();
  preview(true);
  const { send } = await dashboard(f);
  for (const [useV2ByDefault, engine] of [[true, "v1"], [false, "v2"]] as const) {
    patchWorkflowPolicy({ useV2ByDefault });
    const refused = await send(`/api/sessions/${f.session().id}/workflow-review`, "POST", { requestId: `shown-${engine}`, engine });
    assert.equal(refused.status, 409);
    assert.match((await refused.json() as { error: string }).error, /Nothing was started/);
  }
  assert.deepEqual([f.v2.bindings().length, f.store.allRuns().length], [0, 0]);
});

test("Ship it leaves a conversation with a V2 workflow of its own alone", async () => {
  const f = await createV2Fixture();
  preview(true);
  f.bind();
  const { press } = await shipIt(f);
  const refused = await press();
  assert.equal(refused.status, 409);
  assert.match((await refused.json() as { error: string }).error, /already has a different workflow binding/);
  assert.equal(f.store.allRuns().length, 0);
});

test("Ship it stays on V1 while V1 is the default", async () => {
  const f = await createV2Fixture();
  preview(true);
  const { router } = await dashboard(f);
  assert.equal(router.shipReview(f.session().id, "ship-1"), null);
  assert.equal(f.v2.bindings().length, 0);
});

// ---- backups ----

test("a backup brings back the choice, your V2 workflows and the one a kind uses", async () => {
  const f = await createV2Fixture();
  const { v1: manager } = await routed(f);
  preview(true);
  const persona = f.workflows.insertPersona({
    id: "ann", name: "Ann", normalizedName: "ann", description: "", guidanceMarkdown: "Judge.", runner: null, model: null, createdAt: 1, updatedAt: 1,
  });
  assert.ok(persona.ok);
  const at = { x: 0, y: 0 };
  const made = manager.create({
    name: "Restored review", description: "", completionPolicy: { kind: "none" }, engine: "v2", copiedFrom: REVIEW,
    bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 6 },
    draft: {
      nodes: [
        { id: "session", kind: "session", position: at }, { id: "judge", kind: "persona", personaId: "ann", position: at },
        { id: "end", kind: "end", outcome: "Done", position: at },
      ],
      edges: [
        { id: "a", source: "session", sourcePort: "submitted", target: "judge", targetPort: "activate" },
        { id: "b", source: "judge", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "c", source: "judge", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  assert.ok(made.ok);
  assert.ok(manager.publish(made.workflow.id, 1).ok);
  // The fixture's own workflow has judges without a Persona, which no backup can restore.
  openDb().exec(`DELETE FROM workflow_versions WHERE workflow_id != '${made.workflow.id}'; DELETE FROM workflow_definitions WHERE id != '${made.workflow.id}'`);
  const service = new SettingsBackupService(f.workflows, new SettingsBackupStore(join(home, "backups")), () => new Date("2026-12-31T12:00:00Z"), "test", {
    preflightSkills: () => [], preflightCost: () => {}, reconcileSkills: () => {}, reconcileCost: () => {},
  });
  const backUp = async (day: string) => {
    const read = await service.ensureDailySnapshot(day);
    assert.ok(read.status === "ready");
    return read.snapshot;
  };
  // One from before anybody chose, and one with everything.
  const unchosen = await backUp("2026-12-29");
  patchWorkflowPolicy({ useV2ByDefault: true, kindWorkflowDefaults: { ship: made.workflow.id, bugfix: v2.kinds.bugfix } });
  const chosen = await backUp("2026-12-30");
  const workflow = f.workflows.getWorkflow(made.workflow.id)!;

  patchWorkflowPolicy({ useV2ByDefault: false, kindWorkflowDefaults: { ship: null, bugfix: null } });
  preview(false);
  openDb().exec("DELETE FROM workflow_versions; DELETE FROM workflow_definitions");
  assert.equal((await service.restore(chosen.id, chosen.digest)).status, "restored");
  assert.deepEqual([v2ByDefault(), kinds().ship, kinds().bugfix], [true, made.workflow.id, v2.kinds.bugfix]);
  const restored = f.workflows.getWorkflow(made.workflow.id)!;
  assert.deepEqual([restored.engine, restored.copiedFrom, restored.currentVersionId, restored.draft], ["v2", REVIEW, workflow.currentVersionId, workflow.draft]);
  assert.ok(f.workflows.getWorkflowVersionById(workflow.currentVersionId!));

  assert.equal((await service.restore(unchosen.id, unchosen.digest)).status, "restored");
  assert.deepEqual([v2ByDefault(), Object.hasOwn(stored()!, "useV2ByDefault"), kinds().ship], [false, false, REVIEW]);
});
