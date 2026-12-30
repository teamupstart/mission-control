import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { WORKFLOWS_V2_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import type { Task } from "../src/shared/types.ts";
import { createV2Fixture, type V2Fixture, type V2FixtureOptions } from "./helpers/workflow-v2.ts";
import { OPEN_PR, attached, git, secondRepo, step, stepsV2 } from "./helpers/workflow-v2-steps.ts";
import { taskOfV2 } from "./helpers/workflow-v2-trouble.ts";
import { tempDir } from "./temp-root.mjs";

// A task that names a V2 workflow gets it by itself, whatever else is switched off (phase 5,
// section 5, steps 1 and 2).

const home = tempDir("mission-workflow-v2-dispatch-");
process.env.MISSION_HOME = home;
const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { getForemanConfig, setForemanConfig } = await import("../src/server/foreman/config.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { launchInstructions } = await import("../src/server/workflows-v2/instructions.ts");

const flag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled });
after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const MINUTE = 60_000;
const taskFor = (f: V2Fixture, over: Partial<Task> = {}): Task => ({ ...taskOfV2(f, f.session().id), workflowId: f.workflow.workflowId, ...over });
async function fixture(options: V2FixtureOptions = {}): Promise<V2Fixture> {
  openDb().exec("DELETE FROM tasks");
  return createV2Fixture({ stages: [["Ann"], [OPEN_PR]], ...options });
}

test("a dispatched task is bound once, for all its repositories, and always automatically", async () => {
  const lib = secondRepo();
  const f = await fixture({ defaults: { triggerMode: "manual" } });
  f.registry.upsertTask(taskFor(f, { extraRepos: [attached(lib)] }));
  const [binding, ...rest] = f.v2.bindings();
  assert.equal(rest.length, 0);
  assert.deepEqual([binding!.triggerMode, binding!.ownerTaskId, binding!.state], ["foreman_complete", "task-1", "active"]);
  for (let count = 0; count < 3; count += 1) f.registry.upsertTask({ ...taskFor(f, { extraRepos: [attached(lib)] }), title: `again ${count}` });
  f.hook("UserPromptSubmit", "Go on.");
  f.hook("Stop");
  assert.equal(f.store.bindings.all("1 = 1").length, 1);
  assert.deepEqual(f.v2.assignmentBlock(f.workflow.workflowId, f.session()), null);
});

test("each event that can be the last thing missing binds it", async () => {
  // The task names its session after the session is known.
  const byTask = await fixture();
  byTask.registry.upsertTask(taskFor(byTask, { sessionId: null, status: "queued" as never }));
  assert.equal(byTask.v2.bindings().length, 0, "it has no session yet");
  byTask.registry.upsertTask(taskFor(byTask));
  assert.equal(byTask.v2.bindings().length, 1);

  // The session says which conversation it is after the task knew it.
  const bySession = await fixture();
  bySession.registry.applyDiscovery([bySession.discovered({ syntheticId: "late", agentSessionId: null, tty: "ttys-late", pid: 77 } as never)]);
  bySession.registry.upsertTask(taskFor(bySession, { sessionId: "late" }));
  assert.equal(bySession.v2.bindings().length, 0, "a binding belongs to a conversation");
  bySession.registry.applyDiscovery([bySession.discovered({ syntheticId: "late", agentSessionId: "native-late", tty: "ttys-late", pid: 77 })]);
  assert.equal(bySession.v2.bindings().length, 1);

  // Mission Control was not running when it happened.
  const atStart = await fixture();
  await atStart.stop();
  for (const stop of (atStart.v2 as unknown as { stopWatching: Array<() => void> }).stopWatching.splice(0)) stop();
  atStart.registry.upsertTask(taskFor(atStart));
  assert.equal(atStart.store.activeBindings().length, 0);
  await atStart.restart();
  assert.equal(atStart.v2.bindings().length, 1);
});

test("a move that ends without having taken the workflow lets it be bound", async () => {
  const f = await fixture();
  patchWorkflowPolicy({ liveEnabled: false });
  f.registry.upsertTask(taskFor(f));
  assert.equal(f.v2.bindings().length, 0);
  patchWorkflowPolicy({ liveEnabled: true, repoAllowlist: [f.repo] });
  f.registry.emit("event", { type: "session_transfers", page: {}, changed: { state: "aborted" } } as never);
  assert.equal(f.v2.bindings().length, 1);
});

test("a bind that fails is logged once and works on the next event", async (t) => {
  const f = await fixture();
  const logged = t.mock.method(console, "error", () => {});
  patchWorkflowPolicy({ liveEnabled: false });
  f.registry.upsertTask(taskFor(f));
  f.registry.upsertTask({ ...taskFor(f), title: "changed" });
  assert.equal(f.v2.bindings().length, 0);
  assert.equal(logged.mock.calls.filter((call) => String(call.arguments[0]).includes("could not be bound to task task-1")).length, 1);
  patchWorkflowPolicy({ liveEnabled: true, repoAllowlist: [f.repo] });
  f.hook("UserPromptSubmit", "Go on.");
  assert.equal(f.v2.bindings().length, 1);
});

test("a workflow you unbound from a task stays unbound, and an ended task gets none", async () => {
  const f = await fixture();
  f.registry.upsertTask(taskFor(f));
  f.v2.unbind(f.v2.bindings()[0]!.id);
  f.registry.upsertTask({ ...taskFor(f), title: "changed" });
  assert.equal(f.v2.bindings().length, 0);

  // Neither does the task's end bring it back.
  f.registry.upsertTask(taskFor(f, { status: "done" }));
  f.registry.upsertTask(taskFor(f));
  assert.equal(f.v2.bindings().length, 0);

  // It also counts when the task ended a moment before you did it.
  const late = await fixture();
  late.registry.upsertTask(taskFor(late));
  const id = late.v2.bindings()[0]!.id;
  late.registry.upsertTask(taskFor(late, { status: "done" }));
  assert.equal(late.v2.unbind(id).ok, true);
  assert.equal(late.v2.unbind(id).ok, true);
  assert.equal(late.v2.run.store.events.all("binding_id = ? AND kind = 'unbound'", id).length, 1);
  late.registry.upsertTask(taskFor(late));
  assert.equal(late.v2.bindings().length, 0);

  const over = await fixture();
  over.registry.upsertTask(taskFor(over, { status: "done" }));
  assert.equal(over.v2.bindings().length, 0);
});

test("a task that goes on after it was done has its workflow again, with its runs, until you unbind it", async () => {
  const f = await fixture({ stages: [["Ann"]] });
  f.registry.upsertTask(taskFor(f));
  const bound = f.v2.bindings()[0]!.id;
  await f.submit("Done.");
  f.judges.pass(...f.judges.open);
  assert.equal(f.run().state, "finished");
  for (let again = 0; again < 2; again += 1) {
    f.registry.upsertTask(taskFor(f, { status: "done" }));
    assert.equal(f.v2.bindings().length, 0);
    f.registry.upsertTask(taskFor(f));
    assert.deepEqual(f.v2.bindings().map((binding) => binding.id), [bound]);
  }
  // The finished run leaves the later work alone, and Review again works.
  await f.pass(30 * MINUTE);
  assert.equal(f.v2.run.store.allRuns().length, 1);
  const again = f.v2.run.startRound(f.store.bindings.get(f.run().bindingId)!, "operator", "Look at it again.");
  assert.equal(again.state, "judging");
  await f.settled();
  assert.equal(f.v2.run.store.allRuns().length, 2);

  f.v2.unbind(bound);
  f.registry.upsertTask({ ...taskFor(f), title: "changed" });
  assert.equal(f.v2.bindings().length, 0);
});

test("a task launches with Foreman off and with the preview off, and not with Live delivery that isn't allowed", async () => {
  const f = await fixture();
  const { workflowId } = f.workflow;
  const before = getForemanConfig();
  setForemanConfig({ enabled: false });
  flag(false);
  try {
    assert.equal(f.v2.launchBlock(workflowId, { agent: "claude", repoRoot: f.repo }), null);
    f.registry.upsertTask(taskFor(f));
    assert.equal(f.v2.bindings().length, 1, "the task already names it");
    await f.submit();
    assert.equal(f.run().state, "judging");
  } finally {
    flag(true);
    setForemanConfig({ enabled: before.enabled });
  }

  patchWorkflowPolicy({ repoAllowlist: ["/somewhere/else"] });
  assert.match(f.v2.launchBlock(workflowId, { agent: "claude", repoRoot: f.repo })!.message, /Live/);
  assert.equal(f.v2.launchBlock(workflowId), null, "without a repository there is nothing to check yet");
  const preview = await fixture({ defaults: { deliveryMode: "preview" } });
  patchWorkflowPolicy({ liveEnabled: false, repoAllowlist: [] });
  assert.equal(preview.v2.launchBlock(preview.workflow.workflowId, { agent: "claude", repoRoot: preview.repo }), null);
});

test("an unpublished or archived workflow isn't launched", async () => {
  const f = await fixture();
  const { workflowId } = f.workflow;
  const update = (column: string, value: number | null) => openDb().prepare(`UPDATE workflow_definitions SET ${column} = ? WHERE id = ?`).run(value, workflowId);
  update("archived_at", 5);
  assert.match(f.v2.launchBlock(workflowId)!.message, /archived/);
  f.registry.upsertTask(taskFor(f));
  update("archived_at", null);
  update("current_version_id", null);
  assert.match(f.v2.launchBlock(workflowId)!.message, /published version/);
});

test("what a launch said isn't said again in a reminder", async () => {
  const told = async (native: string, opening: string) => {
    const f = await fixture();
    f.registry.applyDiscovery([]);
    f.registry.applyDiscovery([f.discovered({ syntheticId: "fresh", agentSessionId: native, tty: "ttys-fresh", pid: 78 })]);
    f.registry.applyHook({ agent: "claude", event: "UserPromptSubmit", sessionId: native, cwd: f.repo, transcriptPath: null, env: {}, prompt: opening } as never);
    f.registry.upsertTask(taskFor(f, { sessionId: "fresh" }));
    git(f.repo, "switch", "-qc", "work");
    (await import("node:fs")).writeFileSync(`${f.repo}/app.txt`, "two\n");
    f.later(1_000);
    f.registry.applyHook({ agent: "claude", event: "Stop", sessionId: native, cwd: f.repo, transcriptPath: null, env: {} } as never);
    await f.pass(3 * MINUTE);
    await f.pass(MINUTE);
    const [reminder] = f.typed;
    assert.match(reminder ?? "", /^\[Mission Control reminder /);
    return reminder!;
  };
  const knows = await told("native-launched", `Change app.txt.\n\n${launchInstructions("Reviews", null)}`);
  assert.doesNotMatch(knows, /Attach evidence with submit_work/);
  const assigned = await told("native-assigned", "Change app.txt.");
  assert.match(assigned, /Attach evidence with submit_work/);
});

test("the workflow's own prompts, sessions and skills are known to the rest of Mission Control", async () => {
  const f = await stepsV2([["Ann"], [step("Open", "pull_request", { requiredSkillId: "pull-request" })]]);
  assert.deepEqual(f.v2.ownership(f.noteKey)!.ownSkillIds, ["pull-request"]);
  assert.equal(f.v2.facts(f.workflow.workflowId)!.opensPullRequest, true);
  assert.deepEqual(f.v2.submittedSessions(), []);
  await f.submit("Done.");
  assert.deepEqual(f.v2.submittedSessions(), [{ sessionId: f.session().id, submittedAt: f.run().createdAt }]);
  f.judges.pass("Ann");
  await f.pass(11_000);
  const asked = { runId: f.run().id, sessionId: f.session().id, episodeId: "e", promptedAt: Date.now(), promptRevision: null };
  assert.equal(f.v2.ownsLastPrompt(asked), true);
  assert.equal(f.v2.ownsLastPrompt({ ...asked, promptedAt: Date.now() + 10 * MINUTE }), false, "you wrote to it since");
  assert.equal(f.v2.ownsLastPrompt({ ...asked, runId: "another" }), false);
  f.hook("UserPromptSubmit", f.typed.at(-1)!);
  assert.equal(f.v2.ownsLastPrompt(asked), true, "the step's own words arrived");
  f.later(30_000);
  f.hook("UserPromptSubmit", "Rename it too.");
  assert.equal(f.v2.ownsLastPrompt({ ...asked, promptedAt: Date.now() }), false, "you wrote to it half a minute later");
});
