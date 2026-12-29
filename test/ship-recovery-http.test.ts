import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shipRecoveryMarker } from "../src/shared/ship-recovery.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { mkMuxHandle, mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { seedGoal } from "./helpers/goal-seed.ts";

const root = tempDir("mission-ship-recovery-http-");
const home = join(root, "home");
const repo = join(root, "repo");
process.env.MISSION_HOME = home;

execFileSync("git", ["init", "-b", "main", repo]);
writeFileSync(join(repo, "README.md"), "fixture\n");
execFileSync("git", ["add", "README.md"], { cwd: repo });
execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], { cwd: repo });

const {
  closeDb,
  openDb,
  markWorkCycleActive,
  completeWorkCycle,
  workCycleFor,
  consumePromptedGeneration,
  getQueueRow,
} = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { setForemanConfig } = await import("../src/server/foreman/config.ts");

after(() => {
  closeDb();
  rmSync(root, { recursive: true, force: true });
});
openDb();

const registry = new Registry();
const reviews = new ReviewManager(registry);
const tasks = new TaskManager(registry);
const queues = new QueueManager(registry);
const workflows = new WorkflowManager(registry);
const app = buildApp({ registry, reviews, tasks, queues, workflows });
const headers = { host: "127.0.0.1:7317", "content-type": "application/json" };

function seed(
  suffix = "",
  decision: Parameters<typeof consumePromptedGeneration>[0]["decision"] = null,
  kind: "ship" | "bugfix" | "document" | "plan" = "ship",
): { sessionId: string; noteKey: string; taskId: string } {
  const sessionId = `ship-recovery-session${suffix}`;
  const noteKey = `ship-recovery-conversation${suffix}`;
  const taskId = `ship-recovery-task${suffix}`;
  const discovered: DiscoveredSession = {
    syntheticId: sessionId,
    agent: "claude",
    name: "ship recovery",
    nameSource: "process",
    cwd: repo,
    gitBranch: "main",
    gitRoot: repo,
    repoRoot: repo,
    agentSessionId: noteKey,
    pid: 71001,
    tty: "ttys71001",
    terminals: [mkMuxHandle({ session: "ship-recovery", paneId: "%71001" })],
    startedAt: 1,
  };
  registry.applyDiscovery([discovered]);
  registry.upsertTask(mkTask({
    id: taskId,
    title: "Recover the ship task",
    intent: "Implement the requested fix",
    kind,
    status: "running",
    sessionId,
    repoRoot: repo,
    worktreePath: repo,
  }));
  registry.setForemanInvite(sessionId, "dispatch");
  seedGoal(registry, sessionId, {
    prompt: "Implement the requested fix",
    text: "Implement the requested fix",
    objective: "Implement the requested fix",
    focus: "Implement the requested fix",
    relationship: "initial",
    rationale: "Initial task objective",
    objectiveVersion: 1,
    promptRevision: 1,
    resolvedPromptRevision: 1,
    pendingPrompts: [],
    source: "heuristic",
  }, Date.now() - 3 * 60_000);
  const session = registry.getSession(sessionId)!;
  session.hooksSeen = true;
  session.instrumented = true;
  session.stateConfirmed = true;
  session.state = "idle";
  session.lastActivity = Date.now() - 2 * 60_000;
  session.pendingTurns = [];
  assert.equal(registry.ensureQueue(sessionId), noteKey);
  markWorkCycleActive(noteKey, Date.now() - 3 * 60_000);
  completeWorkCycle(noteKey, Date.now() - 2 * 60_000, Date.now() - 2 * 60_000);
  session.workCycle = workCycleFor(noteKey) ?? undefined;
  assert.equal(consumePromptedGeneration({
    noteKey,
    sessionCwd: repo,
    generation: 1,
    episodeKey: "intent:1:1",
    ask: false,
    directHandoff: null,
    decision,
    now: Date.now() - 2 * 60_000,
  }), true);
  setForemanConfig({
    enabled: true,
    mode: "live",
    repoAllowlist: [repo],
    keepShipTasksMoving: true,
    shipRecoveryMinutes: 1,
  });
  return { sessionId, noteKey, taskId };
}

for (const kind of ["ship", "bugfix", "document"] as const) {
test(`the daemon revalidates ${kind} recovery and suppresses it on a new PR`, async () => {
  const { sessionId, noteKey, taskId } = seed(`-${kind}`, null, kind);
  const identity = {
    taskId,
    logicalKey: noteKey,
    generation: 1,
    decisionGeneration: null,
    decisionOutcome: null,
    reason: "idle_empty" as const,
    attempt: 1,
  };
  const claim = {
    ...identity,
    marker: shipRecoveryMarker(identity),
    payloadSummary: "Resume the bounded implementation task.",
  };

  const first = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST",
    headers,
    body: JSON.stringify(claim),
  });
  assert.equal(first.status, 200, await first.clone().text());
  const firstQueue = (await first.json()) as {
    promptedRecovery: { attempt: number; lastDelivery: string } | null;
  };
  assert.deepEqual(firstQueue.promptedRecovery, {
    ...firstQueue.promptedRecovery,
    attempt: 1,
    lastDelivery: "unknown",
  });
  assert.equal(
    firstQueue.promptedRecovery && "episodeKey" in firstQueue.promptedRecovery,
    false,
    "a legacy claim payload remains accepted and retains its legacy shape",
  );

  const duplicate = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST",
    headers,
    body: JSON.stringify(claim),
  });
  assert.equal(duplicate.status, 409, "an unknown claim is already spent");

  const released = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/delivery`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...identity, marker: claim.marker, delivery: "confirmed_undelivered" }),
  });
  assert.equal(released.status, 200, await released.clone().text());
  const retry = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST",
    headers,
    body: JSON.stringify(claim),
  });
  assert.equal(retry.status, 200, "positive non-delivery retries the same attempt");

  const beforeForgery = queues.get(sessionId)?.promptedRecovery;
  writeFileSync(join(repo, "README.md"), "fixture\nambiguous local work\n");
  const forgedTerminal = {
    ...identity,
    reason: "idle_ambiguous" as const,
    attempt: 4,
    marker: shipRecoveryMarker({
      ...identity,
      reason: "idle_ambiguous",
      attempt: 4,
    }),
    payloadSummary: "Claim the reviewer escalated.",
    terminal: true,
  };
  const forged = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST",
    headers,
    body: JSON.stringify(forgedTerminal),
  });
  assert.equal(forged.status, 409, "request shape cannot manufacture a reviewer escalation");
  assert.deepEqual(
    queues.get(sessionId)?.promptedRecovery,
    beforeForgery,
    "a forged terminal claim cannot replace the current durable attempt",
  );
  writeFileSync(join(repo, "README.md"), "fixture\n");

  const session = registry.getSession(sessionId)!;
  session.prUrl = "https://github.com/acme/repo/pull/7";
  session.prNumber = 7;
  session.prState = "open";
  const withPr = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST",
    headers,
    body: JSON.stringify(claim),
  });
  assert.equal(withPr.status, 409, "an observed task-owned PR suppresses every recovery");

  registry.upsertTask({ ...registry.getTask(taskId)!, status: "done" });
  const stale = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST",
    headers,
    body: JSON.stringify(claim),
  });
  assert.equal(stale.status, 409, "a completed task cannot claim recovery");
  assert.deepEqual(await stale.json(), { error: "the managed task is no longer current" });
  assert.deepEqual(queues.get(sessionId)?.promptedRecovery, beforeForgery);
});

}

test("the daemon admits immediate held-gap claims through the existing recovery ledger", async () => {
  const heldDecision = {
    outcome: "held" as const,
    summary: "A focused retry test is missing.",
    gaps: [{ id: "retry-test", path: "test/retry.test.ts", detail: "Cover the 500 path." }],
  };
  const { sessionId, noteKey, taskId } = seed("-immediate", heldDecision);
  const identity = {
    taskId,
    logicalKey: noteKey,
    generation: 1,
    episodeKey: "intent:1:1",
    decisionGeneration: 1,
    decisionOutcome: "held" as const,
    reason: "held_gaps" as const,
    attempt: 1,
  };
  const claim = {
    ...identity,
    marker: shipRecoveryMarker(identity),
    payloadSummary: "Deliver the held completion gaps.",
  };

  setForemanConfig({
    enabled: true,
    mode: "live",
    repoAllowlist: [repo],
    keepShipTasksMoving: false,
    shipRecoveryMinutes: 20,
  });
  const disabled = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...claim, deliveryRoute: "immediate-held" }),
  });
  assert.equal(disabled.status, 409, "the existing keepShipTasksMoving flag governs immediate delivery");

  setForemanConfig({ keepShipTasksMoving: true });
  const quietWindow = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST",
    headers,
    body: JSON.stringify(claim),
  });
  assert.equal(quietWindow.status, 409, "the ordinary shepherd route still waits for its quiet window");

  const immediate = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...claim, deliveryRoute: "immediate-held" }),
  });
  assert.equal(immediate.status, 200, await immediate.clone().text());
  const queue = (await immediate.json()) as {
    promptedRecovery: { reason: string; attempt: number; lastDelivery: string } | null;
  };
  assert.deepEqual(queue.promptedRecovery, {
    ...queue.promptedRecovery,
    episodeKey: "intent:1:1",
    reason: "held_gaps",
    attempt: 1,
    lastDelivery: "unknown",
  });

  markWorkCycleActive(noteKey, Date.now());
  completeWorkCycle(noteKey, Date.now() + 1, Date.now() + 1);
  const secondCycle = workCycleFor(noteKey)!;
  registry.getSession(sessionId)!.workCycle = secondCycle;
  assert.equal(consumePromptedGeneration({
    noteKey,
    sessionCwd: repo,
    generation: 2,
    episodeKey: "intent:1:1",
    ask: false,
    directHandoff: null,
    decision: {
      outcome: "held",
      summary: "The same focused retry test is still missing.",
      gaps: [{
        id: "retry-test",
        severity: "blocking",
        kind: "untested",
        path: "test/retry.test.ts",
        detail: "Cover the 500 path.",
        strikes: 1,
      }],
    },
    now: Date.now() + 2,
  }), true);
  const continued = getQueueRow(noteKey);
  assert.equal(continued?.promptedDecision?.heldRound, 2);
  assert.equal(continued?.promptedRecovery?.attempt, 1);
  assert.equal(continued?.promptedRecovery?.episodeKey, "intent:1:1");

  const makeDue = (): void => {
    const state = getQueueRow(noteKey)?.promptedRecovery;
    assert.ok(state);
    openDb().prepare(`UPDATE foreman_queues SET prompted_recovery = ? WHERE note_key = ?`).run(
      JSON.stringify({ ...state, lastDelivery: "delivered", nextEligibleAt: 0 }),
      noteKey,
    );
    registry.refreshQueue(noteKey);
  };
  const claimAttempt = async (generation: number, attempt: number) => {
    const attemptIdentity = {
      taskId,
      logicalKey: noteKey,
      generation,
      episodeKey: "intent:1:1",
      decisionGeneration: generation,
      decisionOutcome: "held" as const,
      reason: "held_gaps" as const,
      attempt,
    };
    return app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...attemptIdentity,
        marker: shipRecoveryMarker(attemptIdentity),
        payloadSummary: "Deliver the held completion gaps.",
        deliveryRoute: "immediate-held",
      }),
    });
  };

  makeDue();
  const second = await claimAttempt(2, 2);
  assert.equal(second.status, 200, await second.clone().text());

  markWorkCycleActive(noteKey, Date.now() + 3);
  completeWorkCycle(noteKey, Date.now() + 4, Date.now() + 4);
  registry.getSession(sessionId)!.workCycle = workCycleFor(noteKey)!;
  assert.equal(consumePromptedGeneration({
    noteKey,
    sessionCwd: repo,
    generation: 3,
    episodeKey: "intent:1:1",
    ask: false,
    directHandoff: null,
    decision: {
      outcome: "held",
      summary: "The focused retry test remains missing after a third delivery.",
      gaps: [{
        id: "retry-test",
        severity: "blocking",
        kind: "untested",
        path: "test/retry.test.ts",
        detail: "Cover the 500 path.",
        strikes: 2,
      }],
    },
    now: Date.now() + 5,
  }), true);
  registry.refreshQueue(noteKey);
  makeDue();
  const third = await claimAttempt(3, 3);
  assert.equal(third.status, 200, await third.clone().text());
  const exhausted = await claimAttempt(3, 4);
  assert.equal(exhausted.status, 200, await exhausted.clone().text());
  const exhaustedQueue = (await exhausted.json()) as {
    promptedRecovery: { attempt: number; lastDelivery: string; episodeKey?: string } | null;
  };
  assert.deepEqual(exhaustedQueue.promptedRecovery, {
    ...exhaustedQueue.promptedRecovery,
    episodeKey: "intent:1:1",
    attempt: 4,
    lastDelivery: "escalated",
  });
});

test("held-round accounting is episode-scoped and legacy predecessors reset safely", () => {
  const { noteKey } = seed("-held-rounds", {
    outcome: "held",
    summary: "First hold.",
    gaps: [{ id: "first", path: "src/first.ts", detail: "Finish the first path." }],
  });
  assert.equal(getQueueRow(noteKey)?.promptedDecision?.heldRound, 1);

  const consumeNext = (
    generation: number,
    episodeKey: string,
    decision: Parameters<typeof consumePromptedGeneration>[0]["decision"],
  ): void => {
    const now = Date.now() + generation * 10;
    markWorkCycleActive(noteKey, now);
    completeWorkCycle(noteKey, now + 1, now + 1);
    assert.equal(workCycleFor(noteKey)?.generation, generation);
    assert.equal(consumePromptedGeneration({
      noteKey,
      sessionCwd: repo,
      generation,
      episodeKey,
      ask: false,
      directHandoff: null,
      decision,
      now: now + 2,
    }), true);
  };

  consumeNext(2, "intent:1:1", {
    outcome: "held",
    summary: "Second hold with a completely different gap set.",
    gaps: [{ id: "second", path: "src/second.ts", detail: "Finish the second path." }],
  });
  assert.equal(getQueueRow(noteKey)?.promptedDecision?.heldRound, 2);

  consumeNext(3, "intent:1:1", { outcome: "empty", summary: "No changes.", gaps: [] });
  assert.equal(getQueueRow(noteKey)?.promptedDecision?.heldRound, undefined);
  consumeNext(4, "intent:1:1", {
    outcome: "held",
    summary: "Held after a non-held decision.",
    gaps: [{ id: "third", path: "src/third.ts", detail: "Finish the third path." }],
  });
  assert.equal(getQueueRow(noteKey)?.promptedDecision?.heldRound, 1);

  const legacyDecision = {
    logicalKey: noteKey,
    generation: 4,
    outcome: "held",
    summary: "Legacy held decision.",
    gaps: [{ id: "legacy", path: "src/legacy.ts", detail: "Finish the legacy path." }],
    decidedAt: 145,
  };
  openDb().prepare(`UPDATE foreman_queues SET prompted_decision = ? WHERE note_key = ?`)
    .run(JSON.stringify(legacyDecision), noteKey);
  assert.deepEqual(getQueueRow(noteKey)?.promptedDecision, legacyDecision);

  consumeNext(5, "intent:1:1", {
    outcome: "held",
    summary: "A new build follows a legacy predecessor.",
    gaps: [{ id: "new", path: "src/new.ts", detail: "Finish the new path." }],
  });
  assert.equal(getQueueRow(noteKey)?.promptedDecision?.heldRound, 1);

  consumeNext(6, "intent:1:2", {
    outcome: "held",
    summary: "The human accepted a new prompt.",
    gaps: [{ id: "new-intent", path: "src/new.ts", detail: "Follow the new prompt." }],
  });
  assert.equal(getQueueRow(noteKey)?.promptedDecision?.heldRound, 1);
  assert.equal(getQueueRow(noteKey)?.promptedDecision?.episodeKey, "intent:1:2");
});

test("a blocked session's ship-recovery claim is refused at the route and at the registry write", async () => {
  const { sessionId, noteKey, taskId } = seed("-blocked");
  const identity = {
    taskId, logicalKey: noteKey, generation: 1, decisionGeneration: null, decisionOutcome: null,
    reason: "idle_empty" as const, attempt: 1,
  };
  const claim = { ...identity, marker: shipRecoveryMarker(identity), payloadSummary: "Resume the bounded implementation task." };
  const reported = registry.reportBlocker(sessionId, {
    kind: "dependency", reason: "Needs #1402 merged", waitingOn: "Platform", resumeWhen: "#1402 merges",
    referenceUrl: null, details: null,
  });
  assert.equal(reported.ok, true);
  const refused = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST", headers, body: JSON.stringify(claim),
  });
  assert.equal(refused.status, 409);
  // The write boundary reads the live session, which is what closes the window in which a
  // blocker lands while the route awaits the checkout diff.
  assert.equal(registry.claimPromptedRecovery(sessionId, claim), null, "the registry claimed for a blocked session");
  assert.equal(getQueueRow(noteKey)?.promptedRecovery ?? null, null, "a refused claim spent an attempt");

  registry.clearBlocker(sessionId, "operator");
  const accepted = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST", headers, body: JSON.stringify(claim),
  });
  assert.equal(accepted.status, 200, await accepted.clone().text());
});

test("a plan form the operator snoozes after selection has the ship-recovery claim refused at the route and at the registry write", async () => {
  const { sessionId, noteKey, taskId } = seed("-snoozed-plan");
  const identity = {
    taskId, logicalKey: noteKey, generation: 1, decisionGeneration: null, decisionOutcome: null,
    reason: "idle_empty" as const, attempt: 1,
  };
  // The worker selected this recovery on an idle session with nothing outstanding; the claim is
  // the one it would post. Then the agent's filed plan form is snoozed before delivery.
  const claim = { ...identity, marker: shipRecoveryMarker(identity), payloadSummary: "Resume the bounded implementation task." };
  const plan = reviews.create(sessionId, "plan-decisions", "Linter rollout plan", "# Linter rollout", [
    { id: "q", question: "Which linter?", options: [{ id: "a", label: "biome" }, { id: "b", label: "eslint" }] },
  ], { waitMode: "message" });
  reviews.snooze(plan.id, 60 * 60_000, { mode: "hold" });
  const held = registry.getSession(sessionId)!;
  assert.equal(held.pendingReviews, 0, "a snoozed plan is not amber");
  assert.equal(held.snoozedPlanForms, 1);

  const refused = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST", headers, body: JSON.stringify(claim),
  });
  assert.equal(refused.status, 409);
  // The write boundary reads the live session, which closes the window in which the plan is
  // snoozed while the route awaits the checkout diff.
  assert.equal(registry.claimPromptedRecovery(sessionId, claim), null, "the registry claimed for a session holding a snoozed plan");
  assert.equal(getQueueRow(noteKey)?.promptedRecovery ?? null, null, "a refused claim spent an attempt");

  // Control: once the agent takes the plan back, the same claim goes through.
  reviews.withdrawQuestion(sessionId, plan.id, "The scope changed.");
  assert.equal(registry.getSession(sessionId)?.snoozedPlanForms, 0);
  const accepted = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
    method: "POST", headers, body: JSON.stringify(claim),
  });
  assert.equal(accepted.status, 200, await accepted.clone().text());
});

test("a session awaiting its own background process has its ship-recovery claim refused until the deadline, at the route and at the registry write", async () => {
  const wait = (expectedBy: number) => ({
    what: "CI checks on PR #7", wakeSource: "command" as const, expectedBy, referenceUrl: null, details: null,
  });
  const claimFor = (taskId: string, noteKey: string) => {
    const identity = {
      taskId, logicalKey: noteKey, generation: 1, decisionGeneration: null, decisionOutcome: null,
      reason: "idle_empty" as const, attempt: 1,
    };
    return { ...identity, marker: shipRecoveryMarker(identity), payloadSummary: "Resume the bounded implementation task." };
  };

  // The route: refused inside the deadline, accepted once the wait is overdue.
  {
    const { sessionId, noteKey, taskId } = seed("-awaiting-route");
    const claim = claimFor(taskId, noteKey);
    assert.equal(registry.reportAwaiting(sessionId, wait(Date.now() + 20 * 60_000)).ok, true);
    const refused = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
      method: "POST", headers, body: JSON.stringify(claim),
    });
    assert.equal(refused.status, 409);
    assert.equal(getQueueRow(noteKey)?.promptedRecovery ?? null, null, "a refused claim spent an attempt");
    // Declared twenty minutes ago with a ten-minute deadline: overdue now, so the hold has lifted.
    const past = Date.now() - 20 * 60_000;
    assert.equal(registry.reportAwaiting(sessionId, wait(past + 10 * 60_000), past).ok, true);
    const accepted = await app.request(`/api/sessions/${sessionId}/queue/ship-recovery/claim`, {
      method: "POST", headers, body: JSON.stringify(claim),
    });
    assert.equal(accepted.status, 200, await accepted.clone().text());
  }

  // The registry write boundary, on its own clock: refused a millisecond before the deadline,
  // claimed at it.
  {
    const { sessionId, noteKey, taskId } = seed("-awaiting-registry");
    const claim = claimFor(taskId, noteKey);
    const declared = registry.reportAwaiting(sessionId, wait(Date.now() + 20 * 60_000));
    assert.ok(declared.ok);
    const expectedBy = declared.awaiting.expectedBy;
    assert.equal(registry.claimPromptedRecovery(sessionId, claim, expectedBy - 1), null, "the registry claimed for a session inside its wait");
    assert.equal(getQueueRow(noteKey)?.promptedRecovery ?? null, null, "a refused claim spent an attempt");
    assert.ok(registry.claimPromptedRecovery(sessionId, claim, expectedBy), "the deadline passing did not release the claim");
  }
});

/** A published version and an active binding for one conversation, as the bind dialog writes them. */
function bindPlan(sessionId: string, noteKey: string, triggerMode: "manual" | "foreman_complete"): void {
  const versionId = `plan-validation-${sessionId}`;
  const graph = JSON.stringify({ nodes: [
    { id: "s", kind: "session", position: { x: 0, y: 0 } },
    { id: "e", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
  ], edges: [{ id: "se", source: "s", sourcePort: "submitted", target: "e", targetPort: "terminal" }] });
  const defaults = JSON.stringify({ triggerMode, deliveryMode: "live", maxRepairRounds: 1 });
  const db = openDb();
  db.prepare(`INSERT INTO workflow_definitions
    (id,name,normalized_name,description,draft_graph_json,completion_policy_json,binding_defaults_json,
     draft_revision,current_version_id,created_at,updated_at)
    VALUES (?,?,?,'',?,'{"kind":"none"}',?,1,?,1,1)`)
    .run(versionId, versionId, versionId, graph, defaults, versionId);
  db.prepare(`INSERT INTO workflow_versions
    (id,workflow_id,version,source_draft_revision,graph_json,completion_policy_json,binding_defaults_json,published_at)
    VALUES (?,?,1,1,?,'{"kind":"none"}',?,1)`).run(versionId, versionId, graph, defaults);
  workflows.store.insertBinding({
    id: `binding-${sessionId}`, workflowVersionId: versionId, noteKey,
    sessionId, sessionAgent: "claude", sessionName: "plan recovery",
    sessionCwd: repo, sessionRepoRoot: repo, triggerMode, deliveryMode: "live", maxRepairRounds: 1, now: 10,
  });
}

test("a held plan joins the recovery ledger only while its foreman_complete workflow waits on the claim", async () => {
  // The reported stall: Plan Validation is started only by Foreman's completion claim, and
  // a held verdict spends the cycle that claim needed, so the plan sat idle with no run.
  const heldDecision = {
    outcome: "held" as const,
    summary: "The plan's rendered HTML was not verified.",
    gaps: [{ id: "html", path: "docs/plans/x/plan.md", detail: "Verify the retained HTML revision." }],
  };
  const claimFor = (seeded: { noteKey: string; taskId: string }) => {
    const identity = {
      taskId: seeded.taskId,
      logicalKey: seeded.noteKey,
      generation: 1,
      episodeKey: "intent:1:1",
      decisionGeneration: 1,
      decisionOutcome: "held" as const,
      reason: "held_gaps" as const,
      attempt: 1,
    };
    return {
      ...identity,
      marker: shipRecoveryMarker(identity),
      payloadSummary: "Deliver the held plan gaps.",
      deliveryRoute: "immediate-held" as const,
    };
  };
  const post = (sessionId: string, body: unknown) => app.request(
    `/api/sessions/${sessionId}/queue/ship-recovery/claim`,
    { method: "POST", headers, body: JSON.stringify(body) },
  );

  const unbound = seed("-plan-unbound", heldDecision, "plan");
  assert.equal(
    (await post(unbound.sessionId, claimFor(unbound))).status,
    409,
    "an unbound plan's skill owns its own pull request",
  );

  const manual = seed("-plan-manual", heldDecision, "plan");
  bindPlan(manual.sessionId, manual.noteKey, "manual");
  assert.equal(
    (await post(manual.sessionId, claimFor(manual))).status,
    409,
    "a Manual binding waits for the operator's submit",
  );

  const automatic = seed("-plan-automatic", heldDecision, "plan");
  bindPlan(automatic.sessionId, automatic.noteKey, "foreman_complete");
  const claimed = await post(automatic.sessionId, claimFor(automatic));
  assert.equal(claimed.status, 200, await claimed.clone().text());
  const queue = (await claimed.json()) as {
    promptedRecovery: { reason: string; attempt: number; lastDelivery: string } | null;
  };
  assert.equal(queue.promptedRecovery?.reason, "held_gaps");
  assert.equal(queue.promptedRecovery?.attempt, 1);
});

test("a plan binding switched to Manual while the claim reads the diff refuses that recovery", async () => {
  // The route reads plan ownership, then awaits the checkout diff. A binding replaced or
  // switched to Manual inside that await must not be authorized by the answer read before it.
  const heldDecision = {
    outcome: "held" as const,
    summary: "The plan's phase dependencies are incomplete.",
    gaps: [{ id: "phase-deps", path: "docs/plans/x/phase-3.md", detail: "Phase 3 must depend on phase 2." }],
  };
  const seeded = seed("-plan-race", heldDecision, "plan");
  bindPlan(seeded.sessionId, seeded.noteKey, "foreman_complete");
  const identity = {
    taskId: seeded.taskId,
    logicalKey: seeded.noteKey,
    generation: 1,
    episodeKey: "intent:1:1",
    decisionGeneration: 1,
    decisionOutcome: "held" as const,
    reason: "held_gaps" as const,
    attempt: 1,
  };
  const claim = {
    ...identity,
    marker: shipRecoveryMarker(identity),
    payloadSummary: "Deliver the held plan gaps.",
    deliveryRoute: "immediate-held" as const,
  };

  const original = workflows.planPublicationContext.bind(workflows);
  let reads = 0;
  workflows.planPublicationContext = (sessionId: string) => {
    const live = original(sessionId);
    reads += 1;
    // The first read is the pre-diff gate; every later read sees the operator's switch.
    return reads === 1 || live.owner !== "workflow" ? live : { ...live, triggerMode: "manual" };
  };
  try {
    const refused = await app.request(`/api/sessions/${seeded.sessionId}/queue/ship-recovery/claim`, {
      method: "POST",
      headers,
      body: JSON.stringify(claim),
    });
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.ok(reads >= 2, "plan ownership was not read again after the diff");
    assert.equal(registry.getQueue(seeded.sessionId)?.promptedRecovery ?? null, null, "no attempt was claimed");
  } finally {
    workflows.planPublicationContext = original;
  }
});

test("post-PR holds spend one durable claim per fingerprint and at most three per PR", async () => {
  const { holdFingerprint } = await import("../src/server/foreman/ship-shepherd.ts");
  const { sessionId, noteKey, taskId } = seed("-post-pr");
  const live = () => registry.getSession(sessionId)!;
  const post = (path: string, body: unknown) => app.request(`/api/sessions/${sessionId}/${path}`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  const claim = (body: unknown) => post("queue/ship-recovery/claim", body);
  const hold = (id: string, number = 7) => {
    const url = `https://github.com/o/r/pull/${number}`;
    const session = live();
    Object.assign(session, { prState: "open", prNumber: number, prUrl: url });
    markWorkCycleActive(noteKey, Date.now());
    completeWorkCycle(noteKey, Date.now(), Date.now());
    session.workCycle = workCycleFor(noteKey)!;
    const generation = session.workCycle.generation;
    const episodeKey = "intent:1:1";
    assert.ok(registry.consumePromptedGeneration(sessionId, {
      logicalKey: noteKey, generation, ask: false, directHandoff: null,
      expectedIntent: { objective: "Implement the requested fix", objectiveVersion: 1, promptRevision: 1, episodeKey },
      decision: { outcome: "held", summary: `Review ${generation}`,
        gaps: [{ id, path: "test/retry.ts", detail: `Fix ${id}`, strikes: generation }] },
    }));
    const decision = queues.get(sessionId)!.promptedDecision!;
    assert.equal(decision.heldPrUrl, url);
    const identity = {
      taskId, logicalKey: noteKey, generation, episodeKey, decisionGeneration: generation,
      decisionOutcome: "held" as const, reason: "held_gaps" as const, attempt: 1,
      postPr: { url, fingerprint: holdFingerprint(decision) },
    };
    return { ...identity, marker: shipRecoveryMarker(identity), deliveryRoute: "immediate-held" as const, payloadSummary: "Fix tests" };
  };
  const first = hold("retry");
  assert.equal((await claim({ ...first, deliveryRoute: "shepherd" })).status, 409);
  const accepted = await claim(first);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.equal(queues.get(sessionId)?.promptedRecovery?.nextEligibleAt, null);
  assert.equal((await claim(first)).status, 409, "unknown delivery stays spent");
  const inject = () => post("inject", { origin: "foreman", text: "Fix tests", postPrHoldMarker: first.marker });
  const runs = workflows.runs;
  workflows.runs = () => [{ noteKey, sessionId, status: "running" } as ReturnType<typeof runs>[number]];
  try {
    assert.match(await (await inject()).text(), /active workflow/);
  } finally {
    workflows.runs = runs;
  }
  live().state = "working";
  assert.match(await (await inject()).text(), /no longer idle/);
  live().state = "idle";
  live().prState = "closed";
  assert.match(await (await inject()).text(), /closed/);
  live().prState = "open";
  assert.equal((await post("queue/ship-recovery/delivery", { ...first, delivery: "delivered" })).status, 200);
  assert.equal((await inject()).status, 409, "a resolved claim cannot type again");
  assert.equal((await claim(hold("flaky"))).status, 200);
  const duplicate = await claim(hold("retry"));
  assert.equal(duplicate.status, 409);
  assert.match(await duplicate.text(), /duplicate held gaps/);
  assert.equal((await claim(hold("coverage"))).status, 200);
  const capped = await claim(hold("lint"));
  assert.equal(capped.status, 409);
  assert.match(await capped.text(), /limit reached/);
  const next = hold("retry", 8);
  assert.equal((await claim(next)).status, 200, "a different PR has its own budget");
  assert.equal((await post("queue/ship-recovery/delivery", { ...next, delivery: "confirmed_undelivered" })).status, 200);
  assert.equal(queues.get(sessionId)?.promptedRecovery?.nextEligibleAt, null);
  assert.equal((await claim(next)).status, 409, "confirmed non-delivery cannot rearm a post-PR hold");
  const { prHoldRefusal } = await import("../src/server/db.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const reader = new DatabaseSync(join(home, "harness.db"), { readOnly: true });
  try {
    assert.match(prHoldRefusal(first, reader) ?? "", /duplicate/, "a separate connection sees the durable claim");
  } finally {
    reader.close();
  }
});
