import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkTask } from "./helpers/session-fixture.ts";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { LOCAL_PLAN_VALIDATION_WORKFLOW_ID, PLAN_VALIDATION_WORKFLOW_ID, builtinWorkflowVersionId } from "../src/shared/builtin-workflow.ts";
import type { PlanIdentity } from "../src/shared/managed-plans.ts";
import type { ReviewActor } from "../src/shared/types.ts";
import { declaredBlockers } from "../src/shared/backlog.ts";
import { localSourceContent } from "../src/shared/task-source-sync.ts";
import { tempDir } from "./temp-root.mjs";

const home = realpathSync(tempDir("mission-local-publication-"));
process.env.MISSION_HOME = join(home, "state");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { openDb, closeDb, loadActiveTasks } = await import("../src/server/db.ts");
const { savePlan, planContext, readPlanFile, reserveTaskPlans } = await import("../src/server/plans/store.ts");
const { planAuthority } = await import("../src/server/plans/authority.ts");
const { buildInbox } = await import("../src/server/home-dispatch/inbox.ts");
const { freezeLocalPlanSubmission, verifyLocalPlanEvidence, localWorkflowProblem, localPlanAuthorityContext, bindPlanReview } = await import("../src/server/plans/publication.ts");
const { publicationReceipt, taskPlanInputProblem, taskPlanDiscovery, taskPlanDependencyRequirements } = await import("../src/server/plans/inputs.ts");
const { applySkillsConfig } = await import("../src/server/skills/config.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { testRouterForManager } = await import("./helpers/workflow-engine-router.ts");
const managers: InstanceType<typeof WorkflowManager>[] = [];
afterEach(async () => { for (const m of managers.splice(0)) await m.stop(); });
after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
async function fixture(workflow = false, kind: "plan" | "ship" = "plan") {
  const id = randomUUID(), repo = join(home, id);
  const baseSha = seedGitRepo(repo, { branch: "main", files: {}, message: "initial", name: "Test", email: "test@example.com", storeIdentity: false });
  const registry = new Registry();
  registry.applyDiscovery([{ syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: repo, gitRoot: repo, repoRoot: repo, gitBranch: "main", pid: 1, tty: null, terminals: [], startedAt: 1 }]);
  registry.applyHook({ agent: "claude", event: "Stop", sessionId: id, cwd: repo, transcriptPath: null, env: {} });
  const session = registry.getSession(id)!;
  const task = mkTask({ id: `task-${id}`, kind, status: "running", sessionId: id, repoRoot: repo, worktreePath: repo, baseSha, workflowId: workflow ? LOCAL_PLAN_VALIDATION_WORKFLOW_ID : null,
    planPolicy: { version: 2, storage: "local", commitPlanHtml: true }, planInputs: [] });
  registry.upsertTask(task);
  const personas = new PersonaManager(registry), workflows = new WorkflowManager(registry, personas.store);
  managers.push(workflows);
  const tasks = new TaskManager(registry), reviews = new ReviewManager(registry);
  const appOptions = { registry, workflows, personas, tasks, reviews, queues: new QueueManager(registry) };
  let app = buildApp(appOptions);
  const rebindApp = (workflows: InstanceType<typeof WorkflowManager>) => { app = buildApp({ ...appOptions, workflows }); };
  const binding = workflow ? workflows.store.insertBinding({ id: randomUUID(), workflowVersionId: builtinWorkflowVersionId("local-plan-validation", 1), noteKey: noteKeyFor(session), sessionId: id, sessionAgent: "claude", sessionName: id, sessionCwd: repo, sessionRepoRoot: repo, triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1, now: Date.now() }) : null;
  const authority = planAuthority(registry, session, "repo-01");
  // Mixed task storage is independently selected; it never gains plan-only publication rights.
  if (kind === "ship") authority.policy = { version: 2, storage: "local", commitPlanHtml: true };
  const files = [{ name: "plan.md", content: "# Exact local plan\n\nRead the phase." }, { name: "plan.html", content: "<h1>Exact local plan</h1>" }, { name: "phase-1.md", content: "# Implement phase 1" }, { name: "phase-1.html", content: "<h1>Implement phase 1</h1>" }];
  const saved = await savePlan(authority, { repoSlot: "repo-01", requestId: randomUUID(), slug: "local-plan", expectedRevision: 0, files });
  const input: PlanIdentity = { repoKey: saved.manifest.repoKey, planId: saved.manifest.planId, revision: 1 };
  const service = workflows.localPlanPublication(tasks);
  const post = (path: string, body: object) => app.request(path, { method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "application/json", "x-harness-token": ensureToken() }, body: JSON.stringify({ env: {}, sessionId: id, cwd: repo, ...body }) });
  const review = async (action: "answer" | "dismiss" | "revise" = "answer", revision = 1, by: ReviewActor = "human") => {
    const res = await post("/mcp/v2/reviews", { kind: "plan-decisions", title: "Approve bundle", body: "Inspect complete Markdown and HTML", managedPlan: { repoSlot: "repo-01", planId: input.planId, revision } });
    assert.equal(res.status, 200, await res.clone().text());
    const { id: reviewId } = await res.json() as { id: string };
    reviews.resolve(reviewId, action === "revise" ? "answer" : action, null, by, action !== "dismiss" ? [{ decisionId: "approve-final-bundle", selected: [action === "revise" ? "revise" : "approve"], other: null }] : null);
    return reviewId;
  };
  return { id, repo, registry, workflows, tasks, task, session, authority, saved, input, service, post, review, reviews, binding, files, rebindApp };
}

async function restart(f: Awaited<ReturnType<typeof fixture>>) {
  await f.workflows.stop();
  closeDb();
  f.workflows = new WorkflowManager(f.registry, new PersonaManager(f.registry).store);
  managers.push(f.workflows);
  f.service = f.workflows.localPlanPublication(f.tasks);
  f.rebindApp(f.workflows);
}

function frozenValidation(f: Awaited<ReturnType<typeof fixture>>) {
  const runId = randomUUID(), subId = randomUUID();
  const { submission } = f.workflows.store.createInitialSubmission({ id: runId, binding: f.binding!, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: Date.now() }, { id: subId, triggerSource: "manual", triggerKey: subId, context: {}, evidence: {}, now: Date.now() });
  freezeLocalPlanSubmission(f.registry, testRouterForManager(f.workflows, f.registry), f.binding!, submission);
  const content = f.files.filter((file) => file.name.endsWith(".md")).map((file) => `${file.name}\n${file.content}`).join("\n\n");
  f.workflows.store.finalizeSubmissionTextArtifacts(subId, [{ stagingId: randomUUID(), ordinal: 0, displayName: "Final bundle", caption: "Exact Markdown for validation", repositoryScope: "repo-01", mimeType: "text/plain", bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"), content, createdAt: Date.now() }]);
  f.workflows.store.updateSubmissionCapture(subId, { context: {}, evidence: {}, fingerprint: "a".repeat(64), status: "running" });
  f.workflows.store.setRunState(runId, "running", "persona_review", null);
  return { runId, subId };
}

test("local publication recovers when the author exits during validation", async (t) => {
  const f = await fixture(true); await f.review();
  const { runId, subId } = frozenValidation(f);
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "After exited author", intent: "Consume exact plan", backlog: true, workflowId: null,
    planInputs: [{ ...f.input, files: ["plan.md"] }], dependencies: [{ type: "plan", ...f.input }, { type: "task", taskId: f.task.id }] });
  t.mock.method(f.workflows.engine, "start", () => {});
  f.workflows.start();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.registry.applyDiscovery([]);
  assert.equal(f.registry.getSession(f.id)?.state, "exited");
  t.mock.timers.tick(10_000);
  assert.equal(f.registry.getSession(f.id), undefined, "the real eviction path removed the author");
  assert.equal(f.tasks.get(f.task.id)?.status, "running");
  assert.equal(f.workflows.store.getBinding(f.binding!.id)?.state, "active");
  t.mock.timers.reset();
  f.service.reconcile();
  assert.equal(publicationReceipt(f.input), null, "exit cannot substitute for validation");
  f.workflows.store.setSubmissionState(subId, "completed");
  f.workflows.store.setRunState(runId, "completed", "complete", null);
  f.registry.upsertWorkflowRun(f.workflows.store.runSummary(runId)!);
  await f.service.stop();
  const receipt = publicationReceipt(f.input);
  assert.ok(receipt, "the workflow notification publishes without a live author");
  assert.equal(receipt.submissionId, subId);
  assert.equal(f.tasks.get(f.task.id)?.status, "done");
  assert.equal(f.tasks.get(dependent.id)!.dependencies[0]!.satisfiedAt, receipt.publishedAt);
  assert.equal(f.tasks.get(dependent.id)!.dependencies[1]!.satisfiedAt, null);
});

for (const mode of ["validation pending", "unbound receipt", "workflow receipt"]) test(`local publication recovers from durable task state after restart (${mode})`, async (t) => {
  const f = await fixture(mode !== "unbound receipt"); await f.review();
  const validation = f.binding ? frozenValidation(f) : null;
  if (mode === "workflow receipt") {
    f.workflows.store.setSubmissionState(validation!.subId, "completed");
    f.workflows.store.setRunState(validation!.runId, "completed", "complete", null);
  }
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Durable consumer", intent: "Consume exact plan", backlog: true, workflowId: null,
    planInputs: [{ ...f.input, files: ["plan.md"] }], dependencies: [{ type: "plan", ...f.input }, { type: "task", taskId: f.task.id }] });
  const receipt = mode !== "validation pending" ? await f.service.publish(f.authority, f.input) : null;
  if (receipt) f.registry.upsertTask({ ...dependent, dependencies: dependent.dependencies.map((edge) => ({ ...edge, satisfiedAt: null })) });
  await f.workflows.stop(); await f.tasks.stop(); closeDb();
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const complete = t.mock.method(tasks, "complete");
  const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
  managers.push(workflows);
  // The fixture supplies exact durable validation outcomes; never launch model reviewers.
  t.mock.method(workflows.engine, "start", () => {});
  const service = workflows.localPlanPublication(tasks);
  workflows.start();
  registry.applyDiscovery([]);
  assert.equal(registry.getSession(f.id), undefined);
  if (mode === "validation pending") {
    assert.equal(workflows.store.getBinding(f.binding!.id)?.state, "active", "frozen local validation outlives its author");
    assert.equal(tasks.get(f.task.id)?.status, "running", "task ownership survives the empty startup discovery");
    assert.equal(publicationReceipt(f.input), null);
    workflows.store.setSubmissionState(validation!.subId, "completed");
    workflows.store.setRunState(validation!.runId, "completed", "complete", null);
    registry.upsertWorkflowRun(workflows.store.runSummary(validation!.runId)!);
  }
  service.reconcile(); // Duplicate startup/notification signals share the same completion.
  await service.stop();
  const recovered = publicationReceipt(f.input)!;
  assert.ok(recovered);
  if (receipt) assert.deepEqual(recovered, receipt, "completion recovery reuses the exact receipt");
  assert.equal(tasks.get(f.task.id)?.status, "done");
  assert.equal(complete.mock.calls.filter((call) => call.arguments[0] === f.task.id).length, 1);
  assert.equal(tasks.get(dependent.id)!.dependencies[0]!.satisfiedAt, recovered.publishedAt);
  assert.equal(tasks.get(dependent.id)!.dependencies[1]!.satisfiedAt, null);
});

for (const changed of ["cancelled", "new episode", "revoked approval", "paused workflow", "failed workflow", "code changes"] as const) {
  test(`exited local author cannot publish after ${changed}`, async () => {
    const f = await fixture(true);
    const reviewId = await f.review();
    const { runId, subId } = frozenValidation(f);
    f.workflows.store.setSubmissionState(subId, "completed");
    f.workflows.store.setRunState(runId, changed === "failed workflow" ? "failed" : "completed", changed === "failed workflow" ? "failed_outcome" : "complete", null);
    const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Refused recovery", intent: "Wait for valid publication", backlog: true, workflowId: null,
      planInputs: [{ ...f.input, files: ["plan.md"] }], dependencies: [{ type: "plan", ...f.input }] });
    if (changed === "cancelled") f.registry.upsertTask({ ...f.task, status: "cancelled" });
    if (changed === "new episode") f.registry.resetWorkEpisode(f.id);
    if (changed === "revoked approval") {
      const rejection = await f.review("revise");
      openDb().prepare("UPDATE reviews SET resolved_at = 1 WHERE id = ?").run(reviewId);
      openDb().prepare("UPDATE reviews SET resolved_at = 2 WHERE id = ?").run(rejection);
    }
    if (changed === "paused workflow") f.workflows.store.updateBinding(f.binding!.id, { state: "paused" });
    if (changed === "code changes") writeFileSync(join(f.repo, "code.ts"), "export const code = true;");
    f.registry.applyDiscovery([]);
    f.service.reconcile();
    await f.service.stop();
    assert.equal(publicationReceipt(f.input), null);
    assert.notEqual(f.tasks.get(f.task.id)?.status, "done");
    assert.equal(f.tasks.get(dependent.id)!.dependencies[0]!.satisfiedAt, null);
  });
}

test("plan inputs cannot reuse a satisfied merge dependency from an earlier source episode", async () => {
  const f = await fixture(false, "ship");
  const oldEpisode = f.authority.episodeId;
  assert.ok(oldEpisode);
  const input = { ...f.input, files: ["plan.md", "phase-1.md"] };
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Pinned merge", intent: "Read this episode", backlog: true, workflowId: null,
    planInputs: [input], dependencies: [{ type: "task", taskId: f.task.id }] });
  assert.equal((dependent.dependencies[0] as { episodeId: string | null }).episodeId, oldEpisode);
  f.registry.upsertTask({ ...dependent, dependencies: dependent.dependencies.map((edge) => ({ ...edge, satisfiedAt: Date.now() })) });
  assert.equal(taskPlanInputProblem(f.tasks.get(dependent.id)!), null);

  f.registry.resetWorkEpisode(f.id);
  f.registry.upsertTask({ ...f.task, status: "running" });
  f.registry.bindTaskToWorkEpisode(f.task.id, f.id);
  const authority = planAuthority(f.registry, f.registry.getSession(f.id)!, "repo-01");
  assert.notEqual(authority.episodeId, oldEpisode);
  await savePlan(authority, { repoSlot: "repo-01", requestId: randomUUID(), planId: f.input.planId, slug: "local-plan", expectedRevision: 1, files: f.files });
  const nextInput = { ...input, revision: 2 };
  const refused = await f.tasks.update(dependent.id, { planInputs: [nextInput] });
  assert.equal(refused.ok, false, "an earlier merged episode cannot authorize a newer episode's revision");
  assert.match(refused.error!, /originating.*episode/);
  assert.deepEqual(f.tasks.get(dependent.id)!.planInputs, [input]);

  // Stored inputs from before this guard must fail at both delivery boundaries too.
  f.registry.upsertTask({ ...f.tasks.get(dependent.id)!, planInputs: [nextInput] });
  const reloaded = loadActiveTasks().find((task) => task.id === dependent.id)!;
  assert.equal((reloaded.dependencies[0] as { episodeId: string | null }).episodeId, oldEpisode);
  assert.notEqual(reloaded.dependencies[0]!.satisfiedAt, null);
  assert.match(taskPlanInputProblem(reloaded)!, /originating.*episode/);
  for (const result of [await f.tasks.dispatch(dependent.id), await f.tasks.assign(dependent.id, f.id)]) {
    assert.equal(result.ok, false);
    assert.match(result.error!, /originating.*episode/);
  }
  const current = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Current episode", intent: "Wait for its merge", backlog: true, workflowId: null,
    planInputs: [nextInput], dependencies: [{ type: "task", taskId: f.task.id }] });
  assert.equal((current.dependencies[0] as { episodeId: string | null }).episodeId, authority.episodeId);
  assert.match(taskPlanInputProblem(current)!, /waiting/);
  assert.equal(taskPlanInputProblem({ ...current, dependencies: current.dependencies.map((edge) => ({ ...edge, satisfiedAt: Date.now() })) }), null);
  assert.throws(() => f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Wrong episode", intent: "Cannot substitute the current episode", backlog: true, workflowId: null,
    planInputs: [input], dependencies: [{ type: "task", taskId: f.task.id }] }), /originating.*episode/);
});

test("a run summary carries when its run started, for headless mode's inbox to tell a task's own run from an earlier one", async () => {
  const f = await fixture(true); await f.review();
  const { runId } = frozenValidation(f);
  const summary = f.workflows.store.runSummary(runId)!;
  assert.equal(typeof summary.startedAt, "number");
  assert.equal(summary.startedAt, f.workflows.store.getRun(runId)!.startedAt, "the same value the run row holds");
  // Every way the daemon lists runs shares one builder, including the list the inbox reads.
  const started = f.workflows.store.getRun(runId)!.startedAt;
  assert.equal(f.workflows.runs().find((r) => r.id === runId)?.startedAt, started, "manager.runs(), the list the inbox reads");
  assert.equal(f.workflows.store.listRunSummaryPage({ limit: 50, cursor: null }).items.find((r) => r.id === runId)?.startedAt, started, "the paged list");
});

test("the inbox attaches a real run to a task only when it started after the task did", async () => {
  const f = await fixture(true); await f.review();
  const { runId } = frozenValidation(f);
  const runStart = f.workflows.store.getRun(runId)!.startedAt;
  openDb().prepare(`UPDATE tasks SET origin_surface = 'mctl', origin_repo = ? WHERE id = ?`).run(f.repo, f.task.id);
  const cli = { caller: { surface: "cli" as const, repoRoot: null }, sessionId: null, allRepos: true };
  const runOf = () => buildInbox({ registry: f.registry, workflows: f.workflows, workflowRouter: testRouterForManager(f.workflows, f.registry) }, cli).items.find((i) => i.taskId === f.task.id)?.run;

  // The task was dispatched before the run began: the run is its own, read from the real store.
  f.registry.upsertTask({ ...f.task, dispatchedAt: runStart - 1_000 });
  assert.equal(runOf()?.workflowId !== undefined, true, "a run that started after the task did is attached");
  // The task was dispatched after the run began: the run belongs to whichever task held the session before.
  f.registry.upsertTask({ ...f.task, dispatchedAt: runStart + 1_000 });
  assert.equal(runOf(), undefined, "a run that started before the task did is not");
});

// Headless mode (7.9): only `home-approval:` approves from a home session; a later plain `home:` or
// `mctl` request for changes beats it, and a plain `home:` or `mctl` approval is never an approval.
test("a home-approval approves publication, and a later home or mctl refusal revokes it", async () => {
  const f = await fixture(false);
  const first = await f.review("answer", 1, "home-approval:home-1");
  assert.equal(f.service.readiness(f.input).state, "approved", "an accepted home approval counts as human approval");
  const refused = await f.review("revise", 1, "home:home-1");
  openDb().prepare("UPDATE reviews SET resolved_at = ? WHERE id = ?").run(1, first);
  openDb().prepare("UPDATE reviews SET resolved_at = ? WHERE id = ?").run(2, refused);
  assert.equal(f.service.readiness(f.input).state, "blocked", "the later request for changes beats the earlier approval");
  await assert.rejects(f.service.publish(f.authority, f.input), /explicit human approval/);
  assert.equal(publicationReceipt(f.input), null);

  const byCli = await f.review("revise", 1, "mctl");
  openDb().prepare("UPDATE reviews SET resolved_at = ? WHERE id = ?").run(3, byCli);
  assert.equal(f.service.readiness(f.input).state, "blocked");

  const plainApproval = await f.review("answer", 1, "home:home-1");
  openDb().prepare("UPDATE reviews SET resolved_at = ? WHERE id = ?").run(4, plainApproval);
  assert.equal(f.service.readiness(f.input).state, "blocked", "a plain home answer never approves");
  await assert.rejects(f.service.publish(f.authority, f.input), /explicit human approval/);

  const again = await f.review("answer", 1, "home-approval:home-1");
  openDb().prepare("UPDATE reviews SET resolved_at = ? WHERE id = ?").run(5, again);
  assert.equal(f.service.readiness(f.input).state, "approved", "a fresh accepted approval after the refusals counts");
  assert.ok(await f.service.publish(f.authority, f.input), "and publishes");
  assert.ok(publicationReceipt(f.input));
});

for (const workflow of [false, true]) for (const action of ["revise", "dismiss"] as const) {
  test(`later human ${action} revokes final approval (${workflow ? "bound workflow" : "no workflow"})`, async () => {
    const f = await fixture(workflow);
    const firstApproval = await f.review();
    const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Await final approval", intent: "Read approved inputs", backlog: true, workflowId: null,
      planInputs: [{ ...f.input, files: ["plan.md"] }], dependencies: [{ type: "plan", ...f.input }] });
    const originalEdges = dependent.dependencies;
    const rejected = await f.review(action);
    // Pin distinct resolution times so this regression does not depend on clock granularity.
    openDb().prepare("UPDATE reviews SET resolved_at = ? WHERE id = ?").run(1, firstApproval);
    openDb().prepare("UPDATE reviews SET resolved_at = ? WHERE id = ?").run(2, rejected);
    await restart(f);
    assert.equal(f.service.readiness(f.input).state, "blocked");
    await assert.rejects(f.service.publish(f.authority, f.input), /explicit human approval/);
    assert.equal(publicationReceipt(f.input), null);
    assert.deepEqual(f.tasks.get(dependent.id)!.dependencies, originalEdges);
    assert.deepEqual(loadActiveTasks().find((task) => task.id === dependent.id)!.dependencies, originalEdges);

    const newApproval = await f.review();
    assert.equal(f.service.readiness(f.input).state, workflow ? "waiting-workflow" : "approved");
    if (workflow) {
      await assert.rejects(f.service.publish(f.authority, f.input), /successful validation/);
      const id = randomUUID();
      const { submission } = f.workflows.store.createInitialSubmission({ id, binding: f.binding!, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: id, now: Date.now() }, { id: randomUUID(), triggerSource: "manual", triggerKey: id, context: {}, evidence: {}, now: Date.now() });
      freezeLocalPlanSubmission(f.registry, testRouterForManager(f.workflows, f.registry), f.binding!, submission);
      const validation = openDb().prepare("SELECT review_id FROM managed_plan_validations WHERE submission_id = ?").get(submission.id) as { review_id: string };
      assert.equal(validation.review_id, newApproval);
      assert.equal(publicationReceipt(f.input), null, "renewed approval still needs workflow validation");
    } else {
      assert.equal((await f.service.publish(f.authority, f.input)).reviewId, newApproval);
    }
  });
}

test("final approval follows resolution time, fails closed on ties and ignores non-human answers", async () => {
  const f = await fixture();
  const pending = await f.post("/mcp/v2/reviews", { kind: "plan-decisions", title: "Earlier question answered last", body: "Inspect complete bundle", managedPlan: { repoSlot: "repo-01", planId: f.input.planId, revision: 1 } });
  assert.equal(pending.status, 200);
  const { id } = await pending.json() as { id: string };
  const approved = await f.review();
  f.reviews.resolve(id, "answer", null, "human", [{ decisionId: "approve-final-bundle", selected: ["revise"], other: null }]);
  openDb().prepare("UPDATE reviews SET resolved_at = ? WHERE id = ?").run(1, approved);
  openDb().prepare("UPDATE reviews SET resolved_at = ? WHERE id = ?").run(2, id);
  assert.equal(f.service.readiness(f.input).state, "blocked", "the later answer wins even on an older question");
  openDb().prepare("UPDATE reviews SET resolved_at = ? WHERE id = ?").run(2, approved);
  assert.equal(f.service.readiness(f.input).state, "blocked", "conflicting answers at the same millisecond cannot authorize publication");
  const renewed = await f.review();
  const nonHuman = await f.post("/mcp/v2/reviews", { kind: "plan-decisions", title: "Non-human resolution", body: "Inspect complete bundle", managedPlan: { repoSlot: "repo-01", planId: f.input.planId, revision: 1 } });
  const { id: nonHumanId } = await nonHuman.json() as { id: string };
  f.reviews.resolve(nonHumanId, "dismiss", null, "foreman");
  assert.equal((await f.service.publish(f.authority, f.input)).reviewId, renewed);
});

for (const insertContended of [false, true]) test(`concurrent publication returns one durable receipt (insert contention: ${insertContended})`, async (t) => {
  const f = await fixture(); await f.review();
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Concurrent publication", intent: "Consume one exact receipt", backlog: true, workflowId: null,
    planInputs: [{ ...f.input, files: ["plan.md"] }], dependencies: [{ type: "plan", ...f.input }, { type: "task", taskId: f.task.id }] });
  const winnerId = randomUUID();
  if (insertContended) {
    const db = openDb(), prepare = db.prepare.bind(db);
    let injected = false;
    t.mock.method(db, "prepare", (sql: string) => {
      const statement = prepare(sql);
      if (sql.startsWith("INSERT INTO managed_plan_publications") && !injected) {
        injected = true;
        const run = statement.run.bind(statement);
        t.mock.method(statement, "run", (...args: Parameters<typeof statement.run>) => {
          // Deterministically insert the competing winner after the receipt read, at the SQL boundary.
          const winner = { ...JSON.parse(String(args[2])), id: winnerId, publishedAt: 123 };
          prepare("INSERT INTO managed_plan_publications VALUES (?, ?, ?)").run(f.input.planId, f.input.revision, JSON.stringify(winner));
          return run(...args);
        });
      }
      return statement;
    });
  }
  const receipts = await Promise.all(Array.from({ length: 4 }, () => f.service.publish(f.authority, f.input)));
  const stored = publicationReceipt(f.input)!;
  for (const receipt of receipts) assert.deepEqual(receipt, stored);
  if (insertContended) assert.equal(stored.id, winnerId, "return the SQL winner, never an unpersisted receipt");
  const count = openDb().prepare("SELECT count(*) AS n FROM managed_plan_publications WHERE plan_id = ? AND revision = ?").get(f.input.planId, f.input.revision);
  assert.equal(count!.n, 1);
  const edges = f.tasks.get(dependent.id)!.dependencies;
  assert.equal(edges[0]!.satisfiedAt, stored.publishedAt, "release with the persisted receipt timestamp");
  assert.equal(edges[1]!.satisfiedAt, null);
});

test("a filed final bundle the operator snoozed approves nothing: publication refuses and the phase task stays blocked", async () => {
  {
    const f = await fixture();
    const form = f.reviews.create(f.id, "plan-decisions", "Approve bundle", "Inspect complete Markdown and HTML", [
      { id: "approve-final-bundle", question: "Approve this final bundle?", options: [{ id: "approve", label: "Approve" }, { id: "revise", label: "Revise" }] },
    ], { waitMode: "message" });
    bindPlanReview(f.authority, f.input, form.id, testRouterForManager(f.workflows, f.registry));
    const phase = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Implementation phase", intent: "Implement only the phase", backlog: true, workflowId: null,
      planInputs: [{ ...f.input, files: ["plan.md", "phase-1.md"] }], dependencies: [{ type: "plan", ...f.input }, { type: "task", taskId: f.task.id }] });

    f.reviews.snooze(form.id, 60 * 60_000, { mode: "hold" });
    assert.equal(f.registry.getReview(form.id)?.status, "snoozed");
    assert.equal(f.registry.completionHeldByQuestion(f.registry.getSession(f.id)!), true, "the plan task cannot complete");
    await assert.rejects(f.service.publish(f.authority, f.input), /explicit human approval/);
    assert.deepEqual(f.registry.getTask(phase.id)!.dependencies.map((edge) => edge.satisfiedAt), [null, null], "no phase edge is released");
    assert.match(taskPlanInputProblem(f.registry.getTask(phase.id)!)!, /waiting/);
    assert.equal(f.registry.getTask(f.task.id)!.status, "running");

    // Positive control: the same bound form, approved once it comes back, does publish.
    f.reviews.wake(form.id);
    f.reviews.resolve(form.id, "answer", null, "human", [{ decisionId: "approve-final-bundle", selected: ["approve"], other: null }]);
    const receipt = await f.service.publish(f.authority, f.input);
    assert.equal(f.registry.getTask(phase.id)!.dependencies[0]!.satisfiedAt, receipt.publishedAt);
  }
});

test("explicit final approval publishes an exact local receipt, survives restart and pruning, and leaves code merge edges blocked", async () => {
  const f = await fixture();
  await assert.rejects(f.service.publish(f.authority, f.input), /explicit human approval/);
  await f.review("dismiss");
  await assert.rejects(f.service.publish(f.authority, f.input), /explicit human approval/);
  await f.review();
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Implementation phase", intent: "Implement only the phase", backlog: true, workflowId: null,
    planInputs: [{ ...f.input, files: ["plan.md", "phase-1.md"] }], dependencies: [{ type: "plan", ...f.input }, { type: "task", taskId: f.task.id }] });
  assert.match(taskPlanInputProblem(dependent)!, /waiting/);
  await restart(f);
  const receipt = await f.service.publish(f.authority, f.input);
  assert.deepEqual(await f.service.publish(f.authority, f.input), receipt);
  const edges = f.registry.getTask(dependent.id)!.dependencies;
  assert.equal(edges[0]!.satisfiedAt, receipt.publishedAt);
  assert.equal(edges[1]!.satisfiedAt, null);
  assert.equal(f.registry.getTask(f.task.id)!.status, "running", "receipt creation alone does not bypass task lifecycle");
  assert.equal(git(f.repo, "status", "--porcelain"), "");
  await restart(f);
  await f.service.stop();
  assert.deepEqual(publicationReceipt(f.input), receipt);
  assert.deepEqual(loadActiveTasks().find((t) => t.id === dependent.id)!.planInputs, dependent.planInputs);
  openDb().prepare("DELETE FROM tasks WHERE id = ?").run(f.task.id);
  const fresh = new Registry();
  const recreated = new TaskManager(fresh).create({ kind: "ship", repoRoot: f.repo, title: "After pruning", intent: "Use retained exact bytes", backlog: true, workflowId: null,
    planInputs: [{ ...f.input, files: ["plan.md"] }], dependencies: [{ type: "plan", ...f.input }] });
  assert.equal(recreated.dependencies[0]!.satisfiedAt, receipt.publishedAt);
  assert.equal(taskPlanInputProblem(recreated), null);
  const discovery = await taskPlanDiscovery(recreated);
  assert.match(discovery, /docs\/plans/); assert.match(discovery, /read_plan/); assert.ok(discovery.includes(f.input.planId));
  // This is the actual durable receipt and actual remaining edge, retained as focused workflow evidence.
  process.stdout.write(`LOCAL PUBLICATION TRACE ${JSON.stringify({ receipt, artifactEdge: edges[0], ordinaryMergeEdge: edges[1] })}\n`);
});

test("workflow publication requires the approved revision, active exact binding, retained text and completed submission", async () => {
  const f = await fixture(true); await f.review();
  assert.equal(f.service.readiness(f.input).state, "waiting-workflow");
  await assert.rejects(f.service.publish(f.authority, f.input), /successful validation/);
  const binding = f.binding!, runId = randomUUID(), subId = randomUUID();
  const { submission } = f.workflows.store.createInitialSubmission({ id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: Date.now() }, { id: subId, triggerSource: "manual", triggerKey: subId, context: {}, evidence: {}, now: Date.now() });
  freezeLocalPlanSubmission(f.registry, testRouterForManager(f.workflows, f.registry), binding, submission);
  assert.throws(() => verifyLocalPlanEvidence(f.workflows.store, subId), /missing the exact complete Markdown/);
  const content = f.files.filter((file) => file.name.endsWith(".md")).map((file) => `${file.name}\n${file.content}`).join("\n\n");
  f.workflows.store.finalizeSubmissionTextArtifacts(subId, [{ stagingId: randomUUID(), ordinal: 0, displayName: "Final bundle", caption: "Exact Markdown for validation", repositoryScope: "repo-01", mimeType: "text/plain", bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"), content, createdAt: Date.now() }]);
  f.workflows.store.updateSubmissionCapture(subId, { context: {}, evidence: {}, fingerprint: "a".repeat(64), status: "running" });
  for (const state of ["running", "blocked"] as const) {
    f.workflows.store.setRunState(runId, state, state === "blocked" ? "round_limit" : "persona_review", state === "blocked" ? { maxRepairRounds: 1, parkedPhase: "persona_review" } : null);
    await assert.rejects(f.service.publish(f.authority, f.input), /successful validation/);
  }
  f.workflows.store.setSubmissionState(subId, "completed");
  f.workflows.store.setRunState(runId, "completed", "complete", null);
  f.workflows.store.updateBinding(binding.id, { state: "paused" });
  await assert.rejects(f.service.publish(f.authority, f.input), /paused/);
  f.workflows.store.updateBinding(binding.id, { state: "active" });
  assert.equal(f.workflows.store.latestRunForBinding(binding.id)!.status, "completed");
  assert.equal(f.workflows.store.latestSubmission(runId)!.status, "completed");
  await restart(f);
  await f.service.stop(); // Drain startup recovery through the ordinary completion owner.
  const receipt = publicationReceipt(f.input)!;
  assert.ok(receipt, "restart publishes the completed exact validation");
  assert.equal(receipt.submissionId, subId); assert.equal(receipt.bindingId, binding.id);
  assert.equal(receipt.workflowVersionId, binding.workflowVersionId);
});

test("new revisions, damaged inputs, mixed work and incompatible workflows fail closed", async () => {
  const f = await fixture(); await f.review();
  writeFileSync(join(f.repo, "code.ts"), "export const changed = true;");
  await assert.rejects(f.service.publish(f.authority, f.input), /repository changes/);
  rmSync(join(f.repo, "code.ts"));
  const updated = await savePlan(f.authority, { repoSlot: "repo-01", requestId: randomUUID(), planId: f.input.planId, slug: "local-plan", expectedRevision: 1, files: f.files });
  await assert.rejects(f.service.publish(f.authority, f.input), /stale/);
  await assert.rejects(f.service.publish(f.authority, { ...f.input, revision: 2 }), /explicit human approval/);
  await f.review("answer", 2);
  await f.service.publish(f.authority, { ...f.input, revision: 2 });
  assert.equal(publicationReceipt(f.input), null, "newer receipt cannot release the old revision");
  const task = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Pinned", intent: "Read exactly", backlog: true, workflowId: null, planInputs: [{ ...f.input, revision: 2, files: ["plan.md"] }] });
  const context = await planContext(f.authority);
  writeFileSync(join(context.localStore, f.input.planId, "2", "plan.md"), "damaged");
  assert.match(taskPlanInputProblem(task)!, /missing or corrupt/);
  const refusedDispatch = await f.tasks.dispatch(task.id);
  assert.equal(refusedDispatch.ok, false);
  assert.match(refusedDispatch.error!, /missing or corrupt/);
  const refusedAssignment = await f.tasks.assign(task.id, f.session.id);
  assert.equal(refusedAssignment.ok, false);
  assert.match(refusedAssignment.error!, /missing or corrupt/);
  assert.throws(() => readPlanFile(updated.manifest.planId, 2, "plan.md"), /missing or corrupt/);
  const mixed = await fixture(false, "ship"); await mixed.review();
  await assert.rejects(mixed.service.publish(mixed.authority, mixed.input), /mixed code-and-plan/);
  assert.throws(() => mixed.tasks.create({ kind: "ship", repoRoot: mixed.repo, title: "Unsafe bypass", backlog: true, intent: "Do work", dependencies: [{ type: "plan", ...mixed.input }] }), /plan-only source/);
});

test("committed code after an attached repository's task base refuses local publication without releasing its artifact edge", async () => {
  const f = await fixture();
  const attached = mkdtempSync(join(home, "attached-"));
  git(attached, "init", "-q", "-b", "main");
  git(attached, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "initial");
  const baseSha = git(attached, "rev-parse", "HEAD");
  f.registry.upsertTask({ ...f.task, extraRepos: [{
    repoRoot: attached, worktreePath: attached, branch: "main", baseSha,
    provider: null, worktreeLeaseId: null, prUrl: null, prState: null, mergedAt: null,
  }] });
  await f.review();
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Blocked implementation phase", intent: "Use the approved local plan", backlog: true, workflowId: null,
    planInputs: [{ ...f.input, files: ["plan.md", "phase-1.md"] }], dependencies: [{ type: "plan", ...f.input }] });
  const originalEdges = f.registry.getTask(dependent.id)!.dependencies;
  assert.equal(originalEdges[0]!.satisfiedAt, null);
  assert.equal(publicationReceipt(f.input), null);

  writeFileSync(join(attached, "code.ts"), "export const changed = true;\n");
  git(attached, "add", "code.ts");
  git(attached, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Implement code after task base");
  assert.equal(git(f.repo, "status", "--porcelain"), "");
  assert.equal(git(f.repo, "diff", "--name-only", f.task.baseSha!, "HEAD"), "");
  assert.equal(git(attached, "status", "--porcelain"), "", "the working-tree guard alone cannot detect committed code");
  assert.equal(git(attached, "diff", "--name-only", baseSha, "HEAD"), "code.ts");
  assert.equal(f.registry.getTask(f.task.id)!.extraRepos[0]!.baseSha, baseSha);

  await assert.rejects(f.service.publish(f.authority, f.input), /repository changes/);
  assert.equal(publicationReceipt(f.input), null, "refusal must not persist a publication receipt");
  assert.deepEqual(f.registry.getTask(dependent.id)!.dependencies, originalEdges, "refusal must not release the in-memory artifact edge");
  assert.deepEqual(loadActiveTasks().find((task) => task.id === dependent.id)!.dependencies, originalEdges, "refusal must not persist a released artifact edge");
  assert.match(taskPlanInputProblem(f.registry.getTask(dependent.id)!)!, /waiting/);
  assert.equal(f.registry.getTask(f.task.id)!.status, "running");
});

test("versioned tasks authorize scopes and retain exact inputs; malformed persisted state stays blocked", async () => {
  const f = await fixture(); await f.review();
  const request = { title: "Scheduled phase", intent: "Implement only phase 1", repoRoot: f.repo,
    planInputs: [{ ...f.input, files: ["plan.md", "phase-1.md"] }], planPrerequisites: [f.input] };
  const response = await f.post("/mcp/v3/tasks", request);
  assert.equal(response.status, 200, await response.clone().text());
  const task = await response.json() as ReturnType<typeof mkTask>;
  assert.deepEqual(task.planInputs, request.planInputs);
  assert.equal((await f.post("/mcp/v3/tasks", { ...request, unknownPlanInput: true })).status, 400, "versioned contract refuses unknown fields");
  const other = await fixture();
  assert.equal((await other.post("/mcp/v3/tasks", request)).status, 403);
  assert.equal((await f.post("/mcp/v3/tasks", { ...request, targetRepository: other.repo })).status, 403);
  openDb().prepare("UPDATE tasks SET plan_inputs = ? WHERE id = ?").run('{"future":true}', task.id);
  const corrupt = loadActiveTasks().find((t) => t.id === task.id)!;
  assert.match(taskPlanInputProblem(corrupt)!, /corrupt or unsupported/);
  f.registry.upsertTask(corrupt);
  assert.match(loadActiveTasks().find((t) => t.id === task.id)!.planInputError!, /corrupt or unsupported/);
  openDb().prepare("UPDATE tasks SET dependencies = ? WHERE id = ?").run('[{"type":"future","satisfiedAt":1}]', task.id);
  assert.equal(loadActiveTasks().find((t) => t.id === task.id)!.dependencies[0]!.satisfiedAt, null);
});

test("task updates keep exact Markdown inputs paired with every plan publication prerequisite", async () => {
  const f = await fixture();
  await f.review();
  const input = { ...f.input, files: ["plan.md", "phase-1.md"] };
  const edge = { type: "plan" as const, ...f.input };
  const task = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Pinned phase", intent: "Implement the exact phase", backlog: true, workflowId: null, planInputs: [input], dependencies: [edge] });
  const originalEdges = task.dependencies;
  for (const patch of [{ planInputs: [] }, { planInputs: [], dependencies: [edge] }]) {
    const refused = await f.tasks.update(task.id, patch);
    assert.equal(refused.ok, false, "an update cannot leave a plan edge without readable inputs");
    assert.match(refused.error!, /prerequisite.*exact Markdown input/);
    assert.deepEqual(f.tasks.get(task.id)!.planInputs, [input]);
    assert.deepEqual(f.tasks.get(task.id)!.dependencies, originalEdges);
  }
  await restart(f);
  assert.deepEqual(loadActiveTasks().find((row) => row.id === task.id)!.planInputs, [input]);
  assert.throws(() => f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Missing reference", intent: "Cannot infer a phase file", backlog: true, workflowId: null, dependencies: [edge] }), /prerequisite.*exact Markdown input/);
  await f.service.publish(f.authority, f.input);
  assert.equal((await f.tasks.update(task.id, { planInputs: [] })).ok, false, "published edges still need exact readable inputs");

  await savePlan(f.authority, { repoSlot: "repo-01", requestId: randomUUID(), planId: f.input.planId, slug: "local-plan", expectedRevision: 1, files: f.files });
  const nextEdge = { ...edge, revision: 2 };
  const mismatched = await f.tasks.update(task.id, { dependencies: [nextEdge] });
  assert.equal(mismatched.ok, false, "a published revision 1 input cannot stand in for a revision 2 prerequisite");
  assert.match(mismatched.error!, /prerequisite.*exact Markdown input/);
  const nextInput = { ...input, revision: 2 };
  assert.equal((await f.tasks.update(task.id, { planInputs: [nextInput], dependencies: [nextEdge] })).ok, true);
  await restart(f);
  const reloaded = loadActiveTasks().find((row) => row.id === task.id)!;
  assert.deepEqual(reloaded.planInputs, [nextInput]);
  assert.equal(reloaded.dependencies[0]!.type, "plan");
  assert.equal(reloaded.dependencies[0]!.satisfiedAt, null);
  const discovery = await taskPlanDiscovery(reloaded);
  assert.ok(discovery.includes(f.input.planId));
  assert.match(discovery, /revision: 2/);
  assert.match(discovery, /Read Markdown files: plan.md, phase-1.md/);
  assert.match(taskPlanInputProblem({ ...reloaded, planInputs: [] })!, /prerequisite.*exact Markdown input/, "persisted mismatches also refuse delivery");
  assert.equal((await f.tasks.update(task.id, { planInputs: [], dependencies: [] })).ok, true, "an explicit edit may remove both halves together");
});

for (const incompatible of ["session action", "Inspector gate"] as const) test(`local workflow compatibility rejects ${incompatible} using the correct selected or bound version`, async () => {
  const f = await fixture(true);
  const store = f.workflows.store;
  const approvedVersion = store.getWorkflowVersionById(f.binding!.workflowVersionId)!;
  const repositoryVersion = store.getWorkflowVersionById(store.getWorkflow(PLAN_VALIDATION_WORKFLOW_ID)!.currentVersionId!)!;
  const graph = incompatible === "session action" ? repositoryVersion.graph : approvedVersion.graph;
  assert.equal(graph.nodes.some((node) => node.kind === "session_action"), incompatible === "session action");
  const completionPolicy = incompatible === "Inspector gate"
    ? { kind: "inspector", onFindings: "restart_workflow", missingPrAction: "wait" }
    : { kind: "none" };
  // Seed operator-owned versions; built-ins are virtual catalog entries, not SQLite rows.
  const workflowId = randomUUID(), firstId = randomUUID(), id = randomUUID();
  assert.equal(store.insertWorkflow({ id: workflowId, name: workflowId, normalizedName: workflowId, description: "Compatibility fixture", draft: store.getWorkflow(LOCAL_PLAN_VALIDATION_WORKFLOW_ID)!.draft, completionPolicy: approvedVersion.completionPolicy, resumptionPolicy: "manual", bindingDefaults: approvedVersion.bindingDefaults, createdAt: Date.now(), updatedAt: Date.now() }).ok, true);
  const seedVersion = (versionId: string, version: number, graphJson: string, policyJson: string) => openDb().prepare(`INSERT INTO workflow_versions (id, workflow_id, version, source_draft_revision, graph_json, completion_policy_json, binding_defaults_json, published_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(versionId, workflowId, version, version, graphJson, policyJson, JSON.stringify(approvedVersion.bindingDefaults), Date.now());
  const selectVersion = (versionId: string) => openDb().prepare("UPDATE workflow_definitions SET current_version_id = ? WHERE id = ?").run(versionId, workflowId);
  seedVersion(firstId, 1, JSON.stringify(approvedVersion.graph), JSON.stringify(approvedVersion.completionPolicy));
  selectVersion(firstId);
  const bind = (versionId: string) => store.insertBinding({ id: randomUUID(), workflowVersionId: versionId, noteKey: f.binding!.noteKey, sessionId: f.id, sessionAgent: "claude", sessionName: f.id, sessionCwd: f.repo, sessionRepoRoot: f.repo, triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1, now: Date.now() });
  store.updateBinding(f.binding!.id, { state: "archived" });
  const pinned = bind(firstId);
  assert.equal(localWorkflowProblem(workflowId, store), null);
  assert.equal(localPlanAuthorityContext(testRouterForManager(f.workflows, f.registry), f.id).owner, "workflow");
  seedVersion(id, 2, JSON.stringify(graph), JSON.stringify(completionPolicy));
  selectVersion(id);
  assert.match(localWorkflowProblem(workflowId, store)!, /review-only workflow/);
  assert.equal(localPlanAuthorityContext(testRouterForManager(f.workflows, f.registry), f.id).owner, "workflow", "a new current version cannot alter an existing compatible binding");
  store.updateBinding(pinned.id, { state: "archived" });
  bind(id);
  assert.throws(() => localPlanAuthorityContext(testRouterForManager(f.workflows, f.registry), f.id), /publication actions incompatible/);
  selectVersion(firstId);
  assert.equal(localWorkflowProblem(workflowId, store), null);
  assert.throws(() => localPlanAuthorityContext(testRouterForManager(f.workflows, f.registry), f.id), /publication actions incompatible/, "a compatible current version cannot launder an incompatible pinned binding");
});

test("valid plan input replacements clear stored corruption while unrelated and invalid updates retain it", async () => {
  const f = await fixture();
  await f.review();
  await f.service.publish(f.authority, f.input);
  const inputs = [{ ...f.input, files: ["plan.md"] }];
  applySkillsConfig({ planStorage: "local", commitPlanHtml: true });
  const task = f.tasks.create({ kind: "plan", repoRoot: f.repo, title: "Repair inputs", intent: "Consume the exact approved plan", backlog: true, workflowId: null, planInputs: inputs });
  for (const replacement of [inputs, []]) {
    openDb().prepare("UPDATE tasks SET plan_inputs = ? WHERE id = ?").run('{"future":true}', task.id);
    f.registry.upsertTask(loadActiveTasks().find((row) => row.id === task.id)!);
    assert.match(taskPlanInputProblem(f.tasks.get(task.id)!)!, /corrupt or unsupported/);
    assert.equal((await f.tasks.update(task.id, { title: "Still needs input repair" })).ok, true);
    assert.match(f.tasks.get(task.id)!.planInputError!, /corrupt or unsupported/);
    assert.equal((await f.tasks.update(task.id, { planInputs: [{ ...inputs[0]!, revision: 999 }] })).ok, false);
    assert.match(f.tasks.get(task.id)!.planInputError!, /corrupt or unsupported/);
    const repaired = await f.tasks.update(task.id, { planInputs: replacement });
    assert.equal(repaired.ok, true);
    assert.equal(f.tasks.get(task.id)!.planInputError, null);
    assert.deepEqual(f.tasks.get(task.id)!.planInputs, replacement);
    await restart(f);
    const reloaded = loadActiveTasks().find((row) => row.id === task.id)!;
    assert.equal(reloaded.planInputError, null);
    assert.deepEqual(reloaded.planInputs, replacement);
    assert.deepEqual(reloaded.planPolicy, task.planPolicy, "input corruption and repair must preserve the pinned policy");
    assert.equal(taskPlanInputProblem(reloaded), null);
    assert.deepEqual(declaredBlockers(reloaded, []), []);
  }
  openDb().prepare("UPDATE tasks SET plan_policy = ? WHERE id = ?").run('{"future":true}', task.id);
  f.registry.upsertTask(loadActiveTasks().find((row) => row.id === task.id)!);
  assert.equal((await f.tasks.update(task.id, { planInputs: inputs })).ok, true);
  await restart(f);
  const invalidPolicy = loadActiveTasks().find((row) => row.id === task.id)!;
  assert.deepEqual(invalidPolicy.planInputs, inputs);
  assert.match(taskPlanInputProblem(invalidPolicy)!, /policy is corrupt or unsupported/, "an input-only repair cannot erase separate policy corruption");
  assert.equal(declaredBlockers(invalidPolicy, [])[0]?.title, invalidPolicy.planPolicyError);
  applySkillsConfig({ planStorage: "repository", commitPlanHtml: false });
});

test("discovery is read-only and explicit reservation pins every repository once", async () => {
  const f = await fixture(), attached = await fixture();
  applySkillsConfig({ planStorage: "local", commitPlanHtml: true });
  const task = f.tasks.create({ kind: "plan", repoRoot: f.repo, extraRepoRoots: [attached.repo], title: "Reserved plan", intent: "Plan both repositories", backlog: true, workflowId: null });
  const reservations = () => openDb().prepare("SELECT repo_key, plan_id, policy FROM managed_plan_reservations WHERE task_id = ? ORDER BY repo_key").all(task.id);
  const changes = () => openDb().prepare("SELECT total_changes() AS count").get();
  const before = changes();
  const first = await taskPlanDiscovery(task);
  assert.match(first, /repo-01: repository plans/);
  assert.match(first, /repo-02: repository plans/);
  assert.deepEqual(reservations(), []);
  assert.deepEqual(changes(), before, "composing discovery cannot perform a durable write");
  reserveTaskPlans(task);
  const pinned = reservations();
  assert.equal(pinned.length, 2);
  assert.notEqual(pinned[0]!.plan_id, pinned[1]!.plan_id);
  for (const reservation of pinned) assert.deepEqual(JSON.parse(reservation.policy as string), task.planPolicy);
  applySkillsConfig({ planStorage: "repository", commitPlanHtml: false });
  const afterReservation = changes();
  assert.equal(await taskPlanDiscovery(task), first);
  assert.deepEqual(changes(), afterReservation);
  reserveTaskPlans(task);
  assert.deepEqual(reservations(), pinned, "repeated launch preflight preserves each reserved identity and policy");
});

for (const storage of ["repository", "local"] as const) test(`task creation checks and stores one ${storage} policy and workflow selection`, async (t) => {
  const f = await fixture();
  applySkillsConfig({ planStorage: storage, commitPlanHtml: true });
  const workflowId = storage === "local" ? LOCAL_PLAN_VALIDATION_WORKFLOW_ID : PLAN_VALIDATION_WORKFLOW_ID;
  const selectionBlock = f.workflows.workflowSelectionBlock.bind(f.workflows);
  let checked = false;
  t.mock.method(f.workflows, "workflowSelectionBlock", (selected: string) => {
    assert.equal(selected, workflowId);
    checked = true;
    const blocked = selectionBlock(selected);
    // Model a settings edit between route validation and TaskManager persistence.
    applySkillsConfig({ planStorage: storage === "local" ? "repository" : "local", commitPlanHtml: false });
    return blocked;
  });
  const response = await f.post("/api/tasks", { repoRoot: f.repo, title: "Pinned creation", intent: "Plan the change", kind: "plan", backlog: true });
  assert.equal(response.status, 200, await response.clone().text());
  const task = await response.json() as ReturnType<typeof mkTask>;
  assert.equal(checked, true);
  assert.equal(task.workflowId, workflowId);
  assert.equal(task.planPolicy?.storage, storage);
  assert.equal(task.planPolicy?.commitPlanHtml, true);
  assert.deepEqual(loadActiveTasks().find((row) => row.id === task.id)!.planPolicy, task.planPolicy);
  applySkillsConfig({ planStorage: "repository", commitPlanHtml: false });
});

test("local defaults are pinned before dispatch; incompatible explicit workflows and stale binding evidence are refused", async () => {
  const f = await fixture(true);
  const { applySkillsConfig } = await import("../src/server/skills/config.ts");
  applySkillsConfig({ planStorage: "local", commitPlanHtml: true });
  const created = await f.post("/api/tasks", { repoRoot: f.repo, title: "Future local plan", intent: "Plan the next change", kind: "plan", backlog: true });
  assert.equal(created.status, 200, await created.clone().text());
  const task = await created.json() as ReturnType<typeof mkTask>;
  assert.equal(task.workflowId, LOCAL_PLAN_VALIDATION_WORKFLOW_ID);
  assert.deepEqual(task.planPolicy, { version: 2, storage: "local", commitPlanHtml: true });
  applySkillsConfig({ planStorage: "repository", commitPlanHtml: false });
  assert.deepEqual(f.tasks.get(task.id)!.planPolicy, task.planPolicy);
  const incompatible = f.tasks.update(task.id, { workflowId: "builtin-workflow:plan-validation" });
  assert.equal((await incompatible).ok, false);
  await f.review();
  const binding = f.binding!;
  const runId = randomUUID(), subId = randomUUID();
  const { submission } = f.workflows.store.createInitialSubmission({ id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: Date.now() }, { id: subId, triggerSource: "manual", triggerKey: subId, context: {}, evidence: {}, now: Date.now() });
  freezeLocalPlanSubmission(f.registry, testRouterForManager(f.workflows, f.registry), binding, submission);
  f.workflows.store.setSubmissionState(subId, "failed");
  f.workflows.store.setRunState(runId, "failed", "failed_outcome", null);
  await assert.rejects(f.service.publish(f.authority, f.input), /successful validation/);
  f.workflows.store.updateBinding(binding.id, { state: "archived" });
  await assert.rejects(f.service.publish(f.authority, f.input), /explicit human approval/, "archival cannot downgrade a bound approval into an unbound grant");
  const newBinding = f.workflows.store.insertBinding({ id: randomUUID(), workflowVersionId: binding.workflowVersionId, noteKey: binding.noteKey, sessionId: f.id, sessionAgent: "claude", sessionName: f.id, sessionCwd: f.repo, sessionRepoRoot: f.repo, triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 1, now: Date.now() });
  assert.throws(() => freezeLocalPlanSubmission(f.registry, testRouterForManager(f.workflows, f.registry), newBinding, submission), /explicit human approval/);
  assert.equal(publicationReceipt(f.input), null);
});


test("dependency editor guidance retains exact merged origins and names every pinned revision", async () => {
  const f = await fixture(false, "ship");
  const next = await savePlan(f.authority, { repoSlot: "repo-01", requestId: randomUUID(), planId: f.input.planId, slug: "local-plan", expectedRevision: 1, files: f.files });
  const inputs = [1, next.manifest.revision].map(revision => ({ ...f.input, revision, files: ["plan.md"] }));
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Editor guidance", intent: "Keep exact pins", backlog: true, workflowId: null,
    planInputs: inputs, dependencies: [{ type: "task", taskId: f.task.id }] });
  const merged = { ...dependent, dependencies: dependent.dependencies.map(edge => ({ ...edge, satisfiedAt: 10 })) };
  assert.deepEqual(taskPlanDependencyRequirements(merged), {
    requirements: inputs.map(input => ({ input, title: "local-plan", dependencyKeys: [`task:${f.task.id}`] })), error: null,
  });
  const refused = await f.tasks.update(dependent.id, { dependencies: [] });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /local-plan.*revision 1.*originating.*episode/);
  const wrongEpisode = { ...merged, dependencies: merged.dependencies.map(edge => edge.type === "plan" ? edge : ({ ...edge, episodeId: "different-episode" })) };
  assert.match(taskPlanDependencyRequirements(wrongEpisode).error!, /revision 1/);
  assert.deepEqual(taskPlanDependencyRequirements({ ...merged, planInputs: [], planInputError: "Corrupt inputs" }), { requirements: [], error: "Corrupt inputs" });
});

test("dependency guidance follows bare session origins and exact artifact alternatives", async () => {
  const f = await fixture(false, "ship");
  // A taskless writer is a supported origin, independent of source-session liveness.
  openDb().prepare("UPDATE managed_plan_revisions SET task_id = NULL WHERE plan_id = ?").run(f.input.planId);
  const input = { ...f.input, files: ["plan.md"] };
  const sessionEdge = { type: "session" as const, sessionId: f.id, title: "Prior planning session", episodeId: f.authority.episodeId,
    agentSessionId: null, branch: null, prUrl: null, selectedAt: 1, satisfiedAt: 2 };
  const artifactEdge = { ...f.input, type: "plan" as const, title: "Exact artifact", episodeId: null, sessionId: null,
    agentSessionId: null, branch: null, prUrl: null, selectedAt: 1, satisfiedAt: null };
  const task = mkTask({ planInputs: [input], dependencies: [sessionEdge, artifactEdge] });
  assert.deepEqual(taskPlanDependencyRequirements(task).requirements[0]?.dependencyKeys,
    [`session:${f.id}`, `plan:${input.repoKey}:${input.planId}:1`]);
  assert.equal(taskPlanDependencyRequirements({ ...task, dependencies: [{ ...sessionEdge, episodeId: "wrong" }] }).requirements.length, 0);
});

test("published local inputs no longer require their origin edge for editor removal", async () => {
  const f = await fixture();
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Published input", intent: "Read local plan", backlog: true, workflowId: null,
    planInputs: [{ ...f.input, files: ["plan.md"] }], dependencies: [{ type: "plan", ...f.input }] });
  assert.equal(taskPlanDependencyRequirements(dependent).requirements.length, 1);
  await f.review();
  const published = await f.post("/mcp/plans/publish", { repoSlot: "repo-01", planId: f.input.planId, revision: 1 });
  assert.equal(published.status, 200, await published.clone().text());
  assert.deepEqual(taskPlanDependencyRequirements(f.tasks.get(dependent.id)!), { requirements: [], error: null });
  assert.equal((await f.tasks.update(dependent.id, { dependencies: [] })).ok, true);
});

test("per-task plan storage overrides pin policy, follow compatible defaults, and retain the artifact lock", async () => {
  const f = await fixture();
  applySkillsConfig({ planStorage: "repository", commitPlanHtml: true });
  const response = await f.post("/api/tasks", { repoRoot: f.repo, title: "Local override", intent: "Plan locally", kind: "plan", backlog: true, planStorage: "local" });
  assert.equal(response.status, 200, await response.clone().text());
  const task = await response.json() as ReturnType<typeof mkTask>;
  assert.equal(task.planPolicy?.storage, "local");
  assert.equal(task.workflowId, LOCAL_PLAN_VALIDATION_WORKFLOW_ID);
  const edited = await f.tasks.update(task.id, { planStorage: "repository" });
  assert.equal(edited.ok, true, edited.error);
  assert.equal(edited.task?.workflowId, PLAN_VALIDATION_WORKFLOW_ID);
  assert.equal(edited.task?.planPolicy?.commitPlanHtml, true);
  applySkillsConfig({ planStorage: "local", commitPlanHtml: false });
  assert.equal(f.tasks.get(task.id)?.planPolicy?.storage, "repository");
  assert.equal((await f.tasks.update(task.id, { title: "Unrelated edit" })).task?.planPolicy?.storage, "repository");
  const reset = await f.tasks.update(task.id, { planStorage: null });
  assert.equal(reset.ok, true, reset.error);
  assert.equal(reset.task?.planPolicy?.storage, "local");
  assert.equal(reset.task?.planPolicy?.commitPlanHtml, true);
  assert.equal(reset.task?.workflowId, LOCAL_PLAN_VALIDATION_WORKFLOW_ID);
  const incompatible = await f.tasks.update(task.id, { planStorage: "local", workflowId: PLAN_VALIDATION_WORKFLOW_ID });
  assert.equal(incompatible.ok, false);
  assert.equal((await f.tasks.update(task.id, { workflowId: null, planStorage: "repository" })).task?.workflowId, null);
  assert.equal((await f.tasks.update(task.id, { planStorage: "local" })).task?.workflowId, null);
  reserveTaskPlans(f.tasks.get(task.id)!);
  const locked = await f.tasks.update(task.id, { planStorage: "repository" });
  assert.equal(locked.ok, false);
  assert.match(locked.error!, /storage is locked/);
  f.registry.upsertTask({ ...f.task, status: "backlog", sessionId: null });
  const artifactLocked = await f.tasks.update(f.task.id, { planStorage: "repository" });
  assert.equal(artifactLocked.ok, false);
  assert.match(artifactLocked.error!, /storage is locked/);
  f.registry.upsertTask({ ...f.tasks.get(task.id)!, status: "running" });
  assert.equal((await f.tasks.update(task.id, { planStorage: "local" })).ok, false);
  const invalid = await f.post("/api/tasks", { repoRoot: f.repo, title: "Not a plan", intent: "Ship code", kind: "ship", backlog: true, planStorage: "local" });
  assert.equal(invalid.status, 409);
  applySkillsConfig({ planStorage: "repository", commitPlanHtml: false });
});

test("a None plan row does not turn a stored None into Local Plan Validation on a storage edit", async (t) => {
  const f = await fixture();
  applySkillsConfig({ planStorage: "repository", commitPlanHtml: false });
  setWorkflowPolicy({ kindWorkflowDefaults: { plan: null } });
  t.after(() => { setWorkflowPolicy({}); });
  const response = await f.post("/api/tasks", { repoRoot: f.repo, title: "Plan with no review", intent: "Plan it", kind: "plan", backlog: true, workflowId: null });
  assert.equal(response.status, 200, await response.clone().text());
  const task = await response.json() as ReturnType<typeof mkTask>;
  assert.equal(task.workflowId, null);
  const moved = await f.tasks.update(task.id, { planStorage: "local" });
  assert.equal(moved.ok, true, moved.error);
  assert.equal(moved.task?.planPolicy?.storage, "local");
  assert.equal(moved.task?.workflowId, null);
});

test("a plan filed on an older row is refused, not silently re-armed, when moved to local storage", async (t) => {
  const f = await fixture();
  applySkillsConfig({ planStorage: "repository", commitPlanHtml: false });
  setWorkflowPolicy({ kindWorkflowDefaults: { plan: PLAN_VALIDATION_WORKFLOW_ID } });
  t.after(() => { setWorkflowPolicy({}); });
  const response = await f.post("/api/tasks", { repoRoot: f.repo, title: "Plan on the old row", intent: "Plan it", kind: "plan", backlog: true });
  assert.equal(response.status, 200, await response.clone().text());
  const task = await response.json() as ReturnType<typeof mkTask>;
  assert.equal(task.workflowId, PLAN_VALIDATION_WORKFLOW_ID);
  setWorkflowPolicy({ kindWorkflowDefaults: { plan: null } });
  // The task does not record that its Workflow came from a row, so it stays an explicit
  // choice: one that cannot review a local plan is refused rather than swapped out.
  const moved = await f.tasks.update(task.id, { planStorage: "local" });
  assert.equal(moved.ok, false);
  assert.match(moved.error!, /Select Local Plan Validation/);
  assert.equal(f.tasks.get(task.id)?.planPolicy?.storage ?? "repository", "repository");
  assert.equal(f.tasks.get(task.id)?.workflowId, PLAN_VALIDATION_WORKFLOW_ID);
});

for (const committed of [false, true]) test(`legacy plan artifacts lock storage without managed records (committed: ${committed})`, async () => {
  const f = await fixture();
  mkdirSync(join(f.repo, "docs/plans/unrelated"), { recursive: true });
  writeFileSync(join(f.repo, "docs/plans/unrelated/plan.md"), "# Existing unrelated plan\n");
  git(f.repo, "add", "docs/plans");
  git(f.repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "existing plan");
  git(f.repo, "checkout", "-qb", "legacy-plan");
  const task = f.tasks.create({ kind: "plan", repoRoot: f.repo, title: "Legacy planning task", intent: "Legacy planning task", backlog: true, planStorage: "repository" });
  f.registry.upsertTask({ ...task, planPolicy: null, worktreePath: f.repo });
  const unrelated = await f.tasks.update(task.id, { planStorage: "local" });
  assert.equal(unrelated.ok, true, "an unrelated baseline plan must not lock this task");
  f.registry.upsertTask({ ...f.tasks.get(task.id)!, planPolicy: null, workflowId: PLAN_VALIDATION_WORKFLOW_ID });
  mkdirSync(join(f.repo, "docs/plans/legacy"), { recursive: true });
  writeFileSync(join(f.repo, "docs/plans/legacy/plan.md"), "# Legacy task artifact\n");
  if (committed) {
    git(f.repo, "add", "docs/plans/legacy");
    git(f.repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "legacy plan");
  }
  const before = f.tasks.get(task.id);
  const savedBefore = loadActiveTasks().find((saved) => saved.id === task.id);
  const refused = await f.tasks.update(task.id, { planStorage: "local" });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /storage is locked/);
  assert.deepEqual(f.tasks.get(task.id), before);
  assert.deepEqual(loadActiveTasks().find((saved) => saved.id === task.id), savedBefore);
});

test("storage edits fail closed when a prior task checkout cannot be inspected", async () => {
  const f = await fixture();
  const task = f.tasks.create({ kind: "plan", repoRoot: f.repo, title: "Unavailable legacy checkout", intent: "Unavailable legacy checkout", backlog: true, planStorage: "repository" });
  f.registry.upsertTask({ ...task, worktreePath: join(f.repo, "missing-checkout") });
  const before = f.tasks.get(task.id);
  const savedBefore = loadActiveTasks().find((saved) => saved.id === task.id);
  const refused = await f.tasks.update(task.id, { planStorage: "local" });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /Cannot verify existing plan artifacts/);
  assert.deepEqual(f.tasks.get(task.id), before);
  assert.deepEqual(loadActiveTasks().find((saved) => saved.id === task.id), savedBefore);
});

test("a source sync that would drop a pinned plan input's prerequisite is refused whole", async () => {
  const f = await fixture(false, "ship");
  const input = { ...f.input, files: ["plan.md"] };
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Pinned merge", intent: "Read this episode", backlog: true, workflowId: null,
    planInputs: [input], dependencies: [{ type: "task", taskId: f.task.id }] });
  const issue = (externalId: string) => ({ sourceId: "s", externalId, url: `https://github.com/${externalId.replace("#", "/issues/")}` });
  f.registry.upsertTask({ ...f.tasks.get(f.task.id)!, source: issue("acme/demo#2") });
  f.registry.upsertTask({ ...f.tasks.get(dependent.id)!, source: issue("acme/demo#1") });
  const task = f.tasks.get(dependent.id)!;
  const local = localSourceContent(task, { sourceId: "s", tasks: f.tasks.sourceRelationTasks(task) });
  assert.deepEqual(local.blockedBy?.map((b) => b.externalId), ["acme/demo#2"]);
  let persisted = false;
  const applied = await f.tasks.applySourceContent(task.id, task.source!, local, { ...local, title: "Renamed upstream", blockedBy: [] },
    () => { persisted = true; }, () => true, true);
  assert.equal(applied.ok, false);
  assert.equal(applied.refused, true);
  assert.equal(applied.cycle, false);
  assert.match(applied.error!, /originating task\/session work episode/);
  assert.equal(persisted, false, "a refused update must not advance the sync baseline");
  assert.deepEqual(f.tasks.get(dependent.id)!.dependencies.map((d) => d.type === "task" ? d.taskId : d.type), [f.task.id]);
  assert.equal(f.tasks.get(dependent.id)!.title, "Pinned merge");
});

test("explicit revision changes refuse a completed replacement origin without merge proof atomically", async () => {
  const f = await fixture(false, "ship");
  const from = { ...f.input, files: ["plan.md"] };
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Keep the saved origin", intent: "Refuse completion without merge proof", backlog: true, workflowId: null,
    planInputs: [from], dependencies: [{ type: "task", taskId: f.task.id }] });

  f.registry.upsertTask({ ...f.task, status: "done", sessionId: null });
  f.registry.resetWorkEpisode(f.id);
  const replacement = { ...f.task, id: randomUUID(), title: "Completed replacement origin" };
  f.registry.upsertTask(replacement);
  const authority = planAuthority(f.registry, f.registry.getSession(f.id)!, "repo-01");
  assert.equal(authority.taskId, replacement.id);
  const saved = await savePlan(authority, { repoSlot: "repo-01", requestId: randomUUID(), slug: "replacement-plan", expectedRevision: 0, files: f.files });
  const to = { repoKey: saved.manifest.repoKey, planId: saved.manifest.planId, revision: saved.manifest.revision, files: ["phase-1.md"] };
  f.registry.upsertTask({ ...replacement, status: "done", sessionId: null });
  const binding = f.registry.workEpisodeForTask(replacement.id)!;
  assert.equal(binding.episodeId, authority.episodeId);
  assert.equal(binding.mergedAt, null);
  assert.equal(binding.prUrl, null);
  assert.equal(publicationReceipt(to), null);
  const before = structuredClone(f.tasks.get(dependent.id)!);
  const persistedBefore = loadActiveTasks().find(task => task.id === dependent.id)!;
  assert.ok(before.dependencies.every(edge => edge.type !== "task" || edge.taskId !== replacement.id), "no retained replacement edge can authorize the change");

  const refused = await f.tasks.update(dependent.id, { planInputChange: { from, to } });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, `Completed replacement origin "${replacement.title}" has no merge proof for work episode ${binding.episodeId}. Select a revision with verified merge proof.`);
  assert.deepEqual(f.tasks.get(dependent.id), before, "refusal preserves the in-memory pin and dependencies");
  assert.deepEqual(loadActiveTasks().find(task => task.id === dependent.id), persistedBefore, "refusal persists neither half of the pin/origin change");
});

test("explicit revision changes preserve shared origins and never reinterpret mixed local work as publication", async () => {
  const f = await fixture(false, "ship");
  const from = { ...f.input, files: ["plan.md"] };
  const shared = { ...f.input, files: ["phase-1.md"] };
  const dependent = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "Shared plan origin", intent: "Keep the other pin", backlog: true, workflowId: null,
    planInputs: [from, shared], dependencies: [{ type: "task", taskId: f.task.id }] });
  await savePlan(f.authority, { repoSlot: "repo-01", requestId: randomUUID(), planId: f.input.planId, slug: "local-plan", expectedRevision: 1, files: f.files });
  const to = { ...from, revision: 2 };
  const result = await f.tasks.update(dependent.id, { planInputChange: { from, to } });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.task!.planInputs, [to, shared]);
  assert.deepEqual(result.task!.dependencies, dependent.dependencies, "both pins retain their shared exact origin");

  f.registry.resetWorkEpisode(f.id);
  f.registry.upsertTask({ ...f.task, status: "running" });
  f.registry.bindTaskToWorkEpisode(f.task.id, f.id);
  const authority = planAuthority(f.registry, f.registry.getSession(f.id)!, "repo-01");
  await savePlan(authority, { repoSlot: "repo-01", requestId: randomUUID(), planId: f.input.planId, slug: "local-plan", expectedRevision: 2, files: f.files });
  // A separate pin sharing the old task edge prevents replacing its episode silently.
  const refused = await f.tasks.update(dependent.id, { planInputChange: { from: to, to: { ...to, revision: 3 } } });
  assert.equal(refused.ok, false);
  assert.deepEqual(f.tasks.get(dependent.id)!.planInputs, [to, shared]);
  // With only the superseded pin, the same task can move to its new work episode.
  const single = f.tasks.create({ kind: "ship", repoRoot: f.repo, title: "New episode pin", intent: "Use current episode", backlog: true, workflowId: null });
  f.registry.upsertTask({ ...single, planInputs: [to], dependencies: dependent.dependencies });
  const moved = await f.tasks.update(single.id, { planInputChange: { from: to, to: { ...to, revision: 3 } } });
  assert.equal(moved.ok, true, moved.error);
  assert.equal(moved.task!.dependencies[0]!.type, "task");
  assert.equal(moved.task!.dependencies[0]!.episodeId, authority.episodeId);
  assert.equal(moved.task!.dependencies[0]!.satisfiedAt, null, "an older merge cannot satisfy the new episode");
});
