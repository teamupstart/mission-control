import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import type { LlmRunner } from "../src/shared/llm.ts";
import type { PlanIdentity } from "../src/shared/managed-plans.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { routed } from "./helpers/workflow-v2-router.ts";
import type { GraphMember } from "./helpers/workflow-v2-graph.ts";
import { step, stepsV2 } from "./helpers/workflow-v2-steps.ts";
import { createV2Fixture, type V2Fixture, type V2FixtureOptions } from "./helpers/workflow-v2.ts";
import { tempDir } from "./temp-root.mjs";

// A plan that stays out of Git: V2 shows its judges the saved revision, and only a run whose last
// round had the approved one publishes it.

const home = tempDir("mission-workflow-v2-local-plan-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { savePlan } = await import("../src/server/plans/store.ts");
const { planAuthority } = await import("../src/server/plans/authority.ts");
const { LocalPlanPublication, bindPlanReview, finalBundleDecision, localPlanRecoveryPending, localWorkflowProblem } = await import("../src/server/plans/publication.ts");
const { publicationReceipt } = await import("../src/server/plans/inputs.ts");
const { withTaskKindContract } = await import("../src/server/task-contract.ts");

const services: Array<InstanceType<typeof LocalPlanPublication>> = [];
afterEach(async () => { for (const service of services.splice(0)) await service.stop(); });
after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const markdown = (text: string) => [{ name: "plan.md", content: text }, { name: "plan.html", content: "<h1>Plan</h1>" }];

async function planning(options: V2FixtureOptions = {}) {
  const f = await createV2Fixture({ stages: [["Ann"]], ...options });
  const baseSha = execFileSync("git", ["-C", f.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const task = mkTask({
    id: `task-${f.id}`, kind: "plan", status: "running", sessionId: f.session().id, agent: "claude", repoRoot: f.repo, worktreePath: f.repo, baseSha,
    workflowId: f.workflow.workflowId, planPolicy: { version: 2, storage: "local", commitPlanHtml: true }, planInputs: [],
  });
  f.registry.upsertTask(task);
  f.registry.bindTaskToWorkEpisode(task.id, f.session().id);
  if (options.repairRounds !== undefined) f.store.bindings.update(f.v2.bindings()[0]!.id, { maxRepairRounds: options.repairRounds });
  const { router } = await routed(f);
  const tasks = new TaskManager(f.registry);
  tasks.registerLocalPlanStore((target) => router.localPlanStore(target));
  const service = new LocalPlanPublication(f.registry, router, tasks);
  services.push(service);
  const planId = { current: undefined as string | undefined };
  const authority = () => planAuthority(f.registry, f.session(), "repo-01");
  const save = async (text: string, revision: number): Promise<PlanIdentity> => {
    const saved = await savePlan(authority(), {
      repoSlot: "repo-01", requestId: randomUUID(), slug: "local-plan", expectedRevision: revision - 1, files: markdown(text),
      ...(planId.current ? { planId: planId.current } : {}),
    });
    planId.current = saved.manifest.planId;
    return { repoKey: saved.manifest.repoKey, planId: saved.manifest.planId, revision };
  };
  const approve = (plan: PlanIdentity): void => {
    const review = f.reviews.create(f.session().id, "plan-decisions", "Approve it", "The bundle", [finalBundleDecision]);
    bindPlanReview(authority(), plan, review.id, router);
    f.reviews.resolve(review.id, "answer", null, "human", [{ decisionId: "approve-final-bundle", selected: ["approve"], other: null }]);
  };
  /** Everything a finished run or an approval set off has ended. */
  const published = async (plan: PlanIdentity) => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.all((service as unknown as { inFlight: Map<string, Promise<void>> }).inFlight.values());
    return publicationReceipt(plan);
  };
  return { f, task, tasks, router, service, save, approve, authority, published };
}

test("judges get the saved Markdown, and the approved plan is published when its run passes", async () => {
  const { f, task, tasks, service, save, approve, published } = await planning();
  const plan = await save("# The plan\n\nDo it well.\n", 1);
  approve(plan);
  assert.match(service.readiness(plan).reason, /Its review hasn't started yet/);
  const phase = tasks.create({
    kind: "ship", repoRoot: f.repo, title: "The first phase", intent: "Build it", backlog: true, workflowId: null,
    planInputs: [{ ...plan, files: ["plan.md"] }], dependencies: [{ type: "plan", ...plan }],
  });
  await f.submit("The plan is ready.");
  const [text, ...rest] = f.v2.run.deps.evidence.forRound(f.run(), 1);
  assert.equal(rest.length, 0, "the page isn't Markdown, so judges don't get it");
  assert.equal(text!.path, "local-plan/plan.md, revision 1");
  assert.equal(f.v2.files.read(text!.sha256)!.toString("utf8"), "# The plan\n\nDo it well.\n");
  assert.equal(await published(plan), null);
  assert.match(service.readiness(plan).reason, /This revision is being reviewed/);

  f.judges.pass("Ann");
  await f.settled();
  const receipt = await published(plan);
  assert.equal(receipt?.submissionId, f.store.roundOf(f.run().id, 1)!.id);
  assert.equal(receipt?.bindingId, f.run().bindingId);
  assert.equal(tasks.get(task.id)?.status, "done");
  assert.equal(tasks.get(phase.id)!.dependencies[0]!.satisfiedAt, receipt!.publishedAt, "the phases that waited for it are free");
});

test("an approval after the run has passed publishes the plan too", async () => {
  const { f, save, approve, published, router } = await planning();
  const plan = await save("# The plan\n", 1);
  await f.submit();
  f.judges.pass("Ann");
  await f.settled();
  assert.equal(await published(plan), null, "nobody has approved it yet");
  assert.equal(router.planOwner({ sessionId: f.session().id }).owner, "workflow", "the run that reviewed it still owns it");
  approve(plan);
  assert.ok(await published(plan));
});

test("a stopped run and one that went on without a review publish nothing", async () => {
  const { f, service, save, approve, published, authority } = await planning();
  const plan = await save("# The plan\n", 1);
  approve(plan);
  await f.submit();
  f.v2.cancel(f.run().id);
  await f.settled();
  assert.equal(await published(plan), null);
  assert.match(service.readiness(plan).reason, /The run was stopped before this revision passed\. Press Review again/);
  await assert.rejects(service.publish(authority(), plan), /The run was stopped/);

  f.v2.run.startRound(f.store.activeBindings()[0]!, "operator", "Again.");
  await f.settled();
  f.judges.answer("Ann", { is: "skipped", note: "No provider.", unavailable: true });
  await f.settled();
  await f.choose("continue");
  assert.equal(f.run().result, "not_reviewed");
  assert.equal(await published(plan), null);
  assert.match(service.readiness(plan).reason, /nobody has checked this revision/);
});

test("accepting the work publishes the revision of its last round", async () => {
  const { f, save, approve, published } = await planning({ repairRounds: 0 });
  const plan = await save("# The plan\n", 1);
  approve(plan);
  await f.submit();
  f.judges.fail("Ann");
  await f.settled();
  await f.choose("accept");
  assert.equal(f.run().result, "accepted");
  assert.ok(await published(plan));
});

test("a revision saved during a run waits for the round that has it", async () => {
  const { f, service, save, approve, published } = await planning();
  const first = await save("# The plan\n\nOne.\n", 1);
  approve(first);
  await f.submit();
  const second = await save("# The plan\n\nTwo.\n", 2);
  approve(second);
  assert.match(service.readiness(second).reason, /Round 1 started without this revision\. The next round gets it\./);
  f.judges.fail("Ann");
  await f.pass(11_000);
  await f.submit("Changed.");
  const texts = f.v2.run.deps.evidence.forRound(f.run(), 2);
  assert.deepEqual(texts.map((row) => row.path), ["local-plan/plan.md, revision 2"], "the older revision is gone");
  f.judges.pass("Ann");
  await f.settled();
  assert.ok(await published(second));
  assert.equal(publicationReceipt(first), null);
});

test("a revision approved after its run finished asks for Review again, and is published by it", async () => {
  const { f, service, save, approve, published, authority } = await planning();
  const first = await save("# The plan\n\nOne.\n", 1);
  await f.submit();
  f.judges.pass("Ann");
  await f.settled();
  const second = await save("# The plan\n\nTwo.\n", 2);
  approve(second);
  assert.equal(await published(second), null);
  assert.equal(await published(first), null);
  assert.match(service.readiness(second).reason, /newer than the one that was reviewed\. Press Review again/);
  await assert.rejects(service.publish(authority(), second), /Press Review again/);
  assert.ok(f.v2.run.details(f.run().id)!.actions.includes("review-again"));

  f.v2.run.startRound(f.store.activeBindings()[0]!, "operator", "Again.");
  await f.settled();
  f.judges.pass("Ann");
  await f.settled();
  assert.equal((await published(second))?.revision, 2);
});

test("a long plan comes whole, in parts, and one judges can't be given is never published", async () => {
  const { f, service, save, approve, published } = await planning();
  const text = `${"ä line of the plan\n".repeat(8_000)}The end.`;
  const plan = await save(text, 1);
  await f.submit();
  const rows = f.v2.run.deps.evidence.forRound(f.run(), 1);
  assert.ok(rows.length > 1);
  assert.match(rows[1]!.path, /plan\.md, revision 1, part 2 of 3/);
  assert.equal(rows.map((row) => f.v2.files.read(row.sha256)!.toString("utf8")).join(""), text);
  approve(plan);

  f.judges.fail("Ann");
  await f.pass(11_000);
  const tooLong = await save("another line\n".repeat(60_000), 2);
  approve(tooLong);
  await f.submit("Longer.");
  f.judges.pass("Ann");
  await f.settled();
  assert.equal(await published(tooLong), null);
  assert.match(service.readiness(tooLong).reason, /Judges get at most 384 KB of text/);
});

const TEST: GraphMember = { id: "test", kind: "check", slot: "test" };
/** A Command that passes once `fix` was called, so a round can fail after its judge has passed. The checkout stays clean. */
function fixable(f: V2Fixture): () => void {
  const marker = join(home, `fixed-${f.id}`);
  f.setCommand("test", ["/bin/sh", "-c", `test -f '${marker}'`], { maxRuns: 9 });
  return () => writeFileSync(marker, "");
}

test("a judge that passed reads the plan again when a newer revision joins a later round, and only then", async () => {
  const { f, save, approve, published } = await planning({ stages: [["Ann"], [TEST]] });
  const fix = fixable(f);
  await save("# The plan\n\nOne.\n", 1);
  await f.submit();
  f.judges.pass("Ann");
  await f.commandsDone();
  await f.pass(11_000);
  assert.equal(f.run().state, "working", "the Command failed");

  await f.submit("The same plan.");
  await f.commandsDone();
  await f.pass(11_000);
  assert.deepEqual([f.run().round, f.judges.asked.length], [2, 1], "its pass still stands");

  const second = await save("# The plan\n\nTwo.\n", 2);
  approve(second);
  fix();
  await f.submit("A new revision.");
  assert.deepEqual(f.judges.open, ["Ann"], "nobody has read this revision");
  assert.equal(await published(second), null);
  f.judges.pass("Ann");
  await f.commandsDone();
  await f.settled();
  assert.equal((await published(second))?.revision, 2);
});

/** A plan task whose real judge has a model that takes less than half of the longest prompt. */
async function smallModel(reply: object, options: V2FixtureOptions) {
  const { createJudge } = await import("../src/server/workflows-v2/members/judge.ts");
  const { V2Evidence } = await import("../src/server/workflows-v2/evidence.ts");
  const { createReviewScheduler } = await import("../src/server/llm/review-scheduler.ts");
  const prompts: string[] = [];
  const runner = {
    id: "claude", sandbox: null,
    run: async (prompt: string) => {
      prompts.push(prompt);
      if (prompt.length > 250_000) throw new Error("prompt is too long: 210000 tokens > 200000 maximum");
      return JSON.stringify(reply);
    },
  } as unknown as LlmRunner;
  let judge!: ReturnType<typeof createJudge>;
  const plans = await planning({
    ...options,
    realJudge: ({ store, files }) => judge = createJudge({ store, files, evidence: new V2Evidence(store, files), schedule: createReviewScheduler(), runner: () => runner }),
  });
  return { ...plans, prompts, done: async () => { await judge.settled(); await plans.f.commandsDone(); await plans.f.pass(11_000); } };
}
const LONG = "a line of the plan\n".repeat(15_000);

test("a revision that didn't fit a judge's prompt isn't published when you accept what the judge wants changed", async () => {
  const { f, service, save, approve, published, done } = await smallModel(
    { verdict: "fail", summary: "Not yet.", requestedChanges: [{ title: "Say why", rationale: "It doesn't." }] }, { repairRounds: 0 },
  );
  const long = await save(LONG, 1);
  approve(long);
  await f.submit();
  await done();
  await f.choose("accept");
  assert.equal(f.run().result, "accepted");
  assert.equal(await published(long), null);
  assert.match(service.readiness(long).reason, /Ann couldn't be given all of this revision/);
});

test("a revision that didn't fit a judge's prompt isn't published, also when its pass is used again", async () => {
  const { f, service, save, approve, published, prompts, done } = await smallModel({ verdict: "pass", summary: "Fine." }, { stages: [["Ann"], [TEST]] });
  const fix = fixable(f);
  const long = await save(LONG, 1);
  approve(long);
  await f.submit();
  await done();
  assert.equal(prompts.length, 2, "asked again with less in it");
  fix();
  await f.submit("Fixed.");
  await done();
  assert.deepEqual([f.run().round, f.run().state, prompts.length], [2, "finished", 2]);
  assert.equal(await published(long), null);
  assert.match(service.readiness(long).reason, /Ann couldn't be given all of this revision\. Save a shorter one/);

  const short = await save("# The plan\n", 2);
  approve(short);
  f.v2.run.startRound(f.store.activeBindings()[0]!, "operator", "Again.");
  await f.settled();
  await done();
  assert.equal((await published(short))?.revision, 2);
});

test("the author may leave while judges read an approved plan", async () => {
  const { f, task, tasks, save, approve, published, router } = await planning();
  const plan = await save("# The plan\n", 1);
  approve(plan);
  const pending = () => localPlanRecoveryPending(f.registry, tasks.get(task.id)!, router.localPlanStore({ taskId: task.id }));
  assert.equal(pending(), false);
  await f.submit();
  assert.equal(pending(), true);
  f.registry.applyDiscovery([]);
  f.judges.pass("Ann");
  await f.settled();
  assert.ok(await published(plan));
});

test("a review-only V2 workflow can take a local plan, and one that opens a pull request can't", async () => {
  const words = /requires a review-only workflow/;
  for (const [stages, allowed] of [
    [[["Ann"], [step("Look", "session_turn")]], true], [[["Ann"], [step("Save", "repo_commit")]], false], [[["Ann"], [step("Open", "pull_request")]], false],
  ] as const) {
    const f = await stepsV2(stages as never);
    const { router } = await routed(f);
    for (const store of [undefined, router.localPlanStore({ workflowId: f.workflow.workflowId })]) {
      const problem = localWorkflowProblem(f.workflow.workflowId, store);
      if (allowed) assert.equal(problem, null);
      else assert.match(problem!, words);
    }
  }
});

test("a local plan task is told to submit, not to register, commit or attach the plan", async () => {
  const { f, task } = await planning();
  const submitWork = f.v2.launchInstructions(f.workflow.workflowId, true)!;
  const text = withTaskKindContract(task, "Plan it.", { submitWork, planSkills: { htmlPlans: "/html-plans", phasedPlan: "/phased-plan" } });
  assert.match(text, /Submit the saved plan with submit_work/);
  assert.match(text, /judges get the saved plan's Markdown from Mission Control/);
  assert.match(text, /do not commit/i);
  assert.doesNotMatch(text, /You may commit|submit_workflow_evidence|Foreman starts|evidence are registered/);
});
