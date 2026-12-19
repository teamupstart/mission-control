import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { mkMuxHandle, mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import { seedGoal } from "./helpers/goal-seed.ts";

// The operator's submit for a bound workflow Foreman's own pass did not start, through the daemon
// routes: the record compare-and-set, the generation's completion decision, the deterministic
// request id, each refusal, Accept intent and start workflow, and the run's evidence.

const root = tempDir("mission-workflow-unstarted-http-");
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
  readWorkflowAutoSubmit,
  beginWorkflowUnstartedSubmit,
  settleWorkflowUnstartedSubmit,
  refuseInterruptedWorkflowUnstartedSubmits,
} = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { setForemanConfig } = await import("../src/server/foreman/config.ts");
const { foremanLogPath } = await import("../src/server/foreman/decision-log.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { WORKFLOW_AUTO_SUBMIT_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const {
  armUnstartedAfterRecoveryClaim,
  holdUnstartedWorkflow,
  settleUnstartedArmDelivery,
  submitUnstartedWorkflow,
  unstartedProjections,
} = await import("../src/server/workflow-unstarted.ts");
const { unstartedRequestId } = await import("../src/shared/workflow-unstarted.ts");
type AwayWatcher = import("../src/server/away/watcher.ts").AwayWatcher;
const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");

openDb();
const registry = new Registry();
const personas = new PersonaManager(registry);
// Context compaction is a model call; the fallback context keeps this suite off the network.
const workflows = new WorkflowManager(registry, personas.store, {
  compactContext: async (raw) => fallbackWorkflowContext(raw, "test fallback"),
});
// The away watcher, counting the stall passes a record write asks for. Only `tick` is reached.
let stallPasses = 0;
const away = { tick: () => { stallPasses += 1; }, stalls: () => [] } as unknown as AwayWatcher;
const app = buildApp({
  away,
  registry,
  reviews: new ReviewManager(registry),
  tasks: new TaskManager(registry),
  queues: new QueueManager(registry),
  personas,
  workflows,
});
const headers = { host: "127.0.0.1:7317", "content-type": "application/json" };

after(async () => {
  await workflows.settleBackgroundWork();
  await workflows.stop();
  closeDb();
  rmSync(root, { recursive: true, force: true });
});

const SIMPLE_GRAPH = {
  nodes: [
    { id: "s", kind: "session", position: { x: 0, y: 0 } },
    { id: "e", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
  ],
  edges: [{ id: "se", source: "s", sourcePort: "submitted", target: "e", targetPort: "terminal" }],
};

const PERSONA_GRAPH = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    {
      id: "persona",
      kind: "persona",
      persona: {
        sourcePersonaId: "persona-unstarted",
        sourceRevision: 1,
        name: "Evidence reviewer",
        description: "",
        guidanceMarkdown: "Review the evidence.",
        runner: "claude",
        model: "fake",
      },
      position: { x: 100, y: 0 },
    },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 200, y: 0 } },
  ],
  edges: [
    { id: "s-p", source: "session", sourcePort: "submitted", target: "persona", targetPort: "activate" },
    { id: "p-pass", source: "persona", sourcePort: "pass", target: "end", targetPort: "terminal" },
    { id: "p-fail", source: "persona", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
};

type SeedDecision = NonNullable<Parameters<typeof consumePromptedGeneration>[0]["decision"]>;

const RETIRED_PENDING: SeedDecision = {
  outcome: "retired",
  summary: "The diff holds only review artifacts.",
  gaps: [],
  bindingPending: true,
};

interface Seeded {
  sessionId: string;
  noteKey: string;
  bindingId: string;
  versionId: string;
}

/**
 * One idle, invited ship session whose work cycle finished two minutes ago, bound to a Foreman
 * Complete workflow. `decision` consumes generation 1 with that decision; null leaves it unconsumed.
 */
function seed(
  suffix: string,
  options: {
    decision?: SeedDecision | null;
    unresolvedIntent?: boolean;
    graph?: typeof SIMPLE_GRAPH | typeof PERSONA_GRAPH;
  } = {},
): Seeded {
  const sessionId = `unstarted-session-${suffix}`;
  const noteKey = `unstarted-conversation-${suffix}`;
  const discovered: DiscoveredSession = {
    syntheticId: sessionId,
    agent: "claude",
    name: `unstarted ${suffix}`,
    nameSource: "process",
    cwd: repo,
    gitBranch: "main",
    gitRoot: repo,
    repoRoot: repo,
    agentSessionId: noteKey,
    pid: 72001,
    tty: `ttys-${suffix}`,
    terminals: [mkMuxHandle({ session: `unstarted-${suffix}`, paneId: `%${suffix}` })],
    startedAt: 1,
  };
  registry.applyDiscovery([discovered]);
  registry.upsertTask(mkTask({
    id: `unstarted-task-${suffix}`,
    title: "Finish the bound change",
    intent: "Implement the requested fix",
    kind: "ship",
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
  }, Date.now() - 5 * 60_000);
  if (options.unresolvedIntent) {
    registry.upsertGoal(sessionId, {
      promptRevision: 2,
      pendingPrompts: [{ revision: 2, prompt: "also tidy the README" }],
    });
  }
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
  const { bindingId, versionId } = bind(sessionId, noteKey, options.graph ?? SIMPLE_GRAPH);
  if (options.decision) {
    assert.equal(consumePromptedGeneration({
      noteKey,
      sessionCwd: repo,
      generation: 1,
      episodeKey: options.unresolvedIntent ? "intent:1:2" : "intent:1:1",
      ask: false,
      directHandoff: null,
      decision: options.decision,
      now: Date.now() - 2 * 60_000,
    }), true);
  }
  return { sessionId, noteKey, bindingId, versionId };
}

/** A published version and an active Foreman Complete binding, as the bind dialog writes them. */
function bind(sessionId: string, noteKey: string, graph: object): { bindingId: string; versionId: string } {
  const versionId = `unstarted-version-${sessionId}`;
  const json = JSON.stringify(graph);
  const defaults = JSON.stringify({ triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 1 });
  const db = openDb();
  db.prepare(`INSERT INTO workflow_definitions
    (id,name,normalized_name,description,draft_graph_json,completion_policy_json,binding_defaults_json,
     draft_revision,current_version_id,created_at,updated_at)
    VALUES (?,?,?,'','{"nodes":[],"edges":[]}','{"kind":"none"}',?,1,?,1,1)`)
    .run(versionId, "Ship review", versionId, defaults, versionId);
  db.prepare(`INSERT INTO workflow_versions
    (id,workflow_id,version,source_draft_revision,graph_json,completion_policy_json,binding_defaults_json,published_at)
    VALUES (?,?,1,1,?,'{"kind":"none"}',?,1)`).run(versionId, versionId, json, defaults);
  const bindingId = `binding-${sessionId}`;
  workflows.store.insertBinding({
    id: bindingId, workflowVersionId: versionId, noteKey,
    sessionId, sessionAgent: "claude", sessionName: "unstarted",
    sessionCwd: repo, sessionRepoRoot: repo, triggerMode: "foreman_complete", deliveryMode: "live",
    maxRepairRounds: 1, now: 10,
  });
  return { bindingId, versionId };
}

function project(sessionId: string) {
  const session = registry.getSession(sessionId)!;
  return unstartedProjections({ registry, workflows }, [session]).get(sessionId) ?? null;
}

function expectedFor(seeded: Seeded, episodeKey = "intent:1:1") {
  return { bindingId: seeded.bindingId, workflowVersionId: seeded.versionId, episodeKey, generation: 1 };
}

async function post(sessionId: string, action: "submit" | "accept-and-start", expected: unknown) {
  return app.request(`/api/sessions/${sessionId}/workflow-unstarted/${action}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ expected }),
  });
}

setForemanConfig({
  enabled: true,
  mode: "live",
  repoAllowlist: [repo],
  keepShipTasksMoving: true,
  shipRecoveryMinutes: 1,
});

test("the routes are hidden while the preview flag is off", async () => {
  const seeded = seed("flag-off", { decision: RETIRED_PENDING });
  const response = await post(seeded.sessionId, "submit", expectedFor(seeded));
  assert.equal(response.status, 404);
  assert.equal(readWorkflowAutoSubmit(seeded.noteKey), null, "a hidden route wrote a record");
});

test("Submit now on a retired generation starts the run and keeps the retired decision", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_AUTO_SUBMIT_FLAG_ID, enabled: true });
  const seeded = seed("retired", { decision: RETIRED_PENDING });
  const facts = project(seeded.sessionId);
  assert.equal(facts?.cause, "artifact_only");
  assert.equal(facts?.mode, "notice");
  assert.equal(facts?.workflowName, "Ship review");

  const response = await post(seeded.sessionId, "submit", expectedFor(seeded));
  assert.equal(response.status, 202, await response.clone().text());
  const body = (await response.json()) as { runId: string; record: { state: string; runId: string } };
  assert.equal(body.record.state, "submitted");
  assert.equal(body.record.runId, body.runId);

  const run = workflows.store.getRun(body.runId);
  assert.ok(run, "the submit created no run");
  assert.equal(run.bindingId, seeded.bindingId);
  const submission = workflows.store.listSubmissions(body.runId)[0];
  assert.equal(submission?.triggerKey?.includes(unstartedRequestId(expectedFor(seeded))), true,
    "the run was not keyed by the deterministic request id");

  const row = getQueueRow(seeded.noteKey);
  assert.equal(row?.promptedDecision?.outcome, "retired", "the retired entry was rewritten");
  assert.equal(row?.promptedDecision?.bindingPending, true);
  const log = readFileSync(foremanLogPath(), "utf8");
  const line = log.split("\n").find((entry) => entry.includes(seeded.sessionId) || entry.includes("unstarted retired"));
  assert.ok(line, `no completion decision line in foreman.log:\n${log}`);
  assert.match(line, /operator_submitted/);
  assert.match(line, /previous=retired/);
  assert.match(line, /origin=operator/);
  assert.doesNotMatch(log, /auto_submitted/, "an operator path recorded auto_submitted");

  assert.equal(project(seeded.sessionId), null, "the row outlived its submit");

  const replay = await post(seeded.sessionId, "submit", expectedFor(seeded));
  assert.equal(replay.status, 200, await replay.clone().text());
  const replayed = (await replay.json()) as { runId: string; idempotent: boolean };
  assert.equal(replayed.runId, body.runId, "a replay started a second run");
  assert.equal(replayed.idempotent, true);
});

test("Submit now on an unconsumed generation consumes it with operator_submitted", async () => {
  // Quiet past the window with no verdict: Foreman skipped the finished work.
  const seeded = seed("unconsumed");
  const session = registry.getSession(seeded.sessionId)!;
  session.instrumented = false;
  session.stateConfirmed = false;
  assert.equal(project(seeded.sessionId)?.cause, "stale_signal");

  const response = await post(seeded.sessionId, "submit", expectedFor(seeded));
  assert.equal(response.status, 202, await response.clone().text());
  const row = getQueueRow(seeded.noteKey);
  assert.equal(row?.promptedConsumedGeneration, 1);
  assert.equal(row?.promptedDecision?.outcome, "operator_submitted");
  assert.equal(row?.promptedDecision?.bindingPending, undefined);
});

test("the record compare-and-set has one winner, on an unconsumed and on a retired generation", () => {
  for (const [suffix, decision] of [["cas-unconsumed", null], ["cas-retired", RETIRED_PENDING]] as const) {
    const seeded = seed(suffix, { decision });
    const base = {
      noteKey: seeded.noteKey,
      sessionCwd: repo,
      expected: expectedFor(seeded),
      cause: decision ? "artifact_only" as const : "unknown_skip" as const,
      observedRecord: null,
      consumedOutcome: decision ? "retired" as const : null,
      outcome: "operator_submitted" as const,
      summary: "test",
      now: Date.now(),
    };
    const winner = beginWorkflowUnstartedSubmit(base);
    assert.equal(winner.ok, true, `${suffix}: the first submit lost`);
    const loser = beginWorkflowUnstartedSubmit(base);
    assert.deepEqual(loser, { ok: false, reason: "record_changed" }, `${suffix}: a second submit also won`);
    assert.equal(readWorkflowAutoSubmit(seeded.noteKey)?.state, "submitting");
  }
});

test("a generation Foreman consumed after the read loses the compare-and-set", () => {
  const seeded = seed("cas-raced");
  assert.equal(consumePromptedGeneration({
    noteKey: seeded.noteKey,
    sessionCwd: repo,
    generation: 1,
    episodeKey: "intent:1:1",
    ask: false,
    directHandoff: null,
    decision: { outcome: "workflow_claimed", summary: "Foreman claimed it", gaps: [] },
    now: Date.now(),
  }), true);
  const lost = beginWorkflowUnstartedSubmit({
    noteKey: seeded.noteKey,
    sessionCwd: repo,
    expected: expectedFor(seeded),
    cause: "unknown_skip",
    observedRecord: null,
    consumedOutcome: null,
    outcome: "operator_submitted",
    summary: "test",
    now: Date.now(),
  });
  assert.deepEqual(lost, { ok: false, reason: "generation_changed" });
  assert.equal(readWorkflowAutoSubmit(seeded.noteKey), null);
});

test("a stale expectation is refused: version changed, binding inactive, another episode", async () => {
  const seeded = seed("stale", { decision: RETIRED_PENDING });
  for (const expected of [
    { ...expectedFor(seeded), workflowVersionId: "another-version" },
    { ...expectedFor(seeded), episodeKey: "intent:1:9" },
    { ...expectedFor(seeded), generation: 2 },
  ]) {
    const response = await post(seeded.sessionId, "submit", expected);
    assert.equal(response.status, 409);
    assert.equal(((await response.json()) as { code: string }).code, "stale_expectation");
  }
  openDb().prepare(`UPDATE workflow_bindings SET state = 'paused' WHERE id = ?`).run(seeded.bindingId);
  assert.equal(project(seeded.sessionId), null, "a paused binding still drew a row");
  const paused = await post(seeded.sessionId, "submit", expectedFor(seeded));
  assert.equal(paused.status, 409);
  assert.equal(((await paused.json()) as { code: string }).code, "stale_expectation");
  assert.equal(readWorkflowAutoSubmit(seeded.noteKey), null, "a refused expectation wrote a record");
});

test("a submit the workflow refuses records the refusal and keeps the row", async () => {
  for (const reason of ["run_active", "intent_proposal_open"] as const) {
    const seeded = seed(`refused-${reason}`, { decision: RETIRED_PENDING });
    const original = workflows.enqueueSubmit;
    workflows.enqueueSubmit = (() => ({
      ok: false,
      reason,
      message: `refused: ${reason}`,
      ...(reason === "intent_proposal_open" ? { current: { reviewId: "review-intent-1" } } : {}),
    })) as unknown as typeof workflows.enqueueSubmit;
    try {
      const response = await post(seeded.sessionId, "submit", expectedFor(seeded));
      assert.equal(response.status, 409);
      const body = (await response.json()) as {
        code: string;
        reviewId?: string;
        record: { state: string; refusal: string; refusalCode: string };
      };
      assert.equal(body.code, `workflow_${reason}`);
      assert.equal(body.record.state, "refused");
      // The code and the message are stored apart: the row draws the message as written.
      assert.equal(body.record.refusal, `refused: ${reason}`);
      assert.equal(body.record.refusalCode, reason);
      if (reason === "intent_proposal_open") assert.equal(body.reviewId, "review-intent-1");
    } finally {
      workflows.enqueueSubmit = original;
    }
    const facts = project(seeded.sessionId);
    assert.equal(facts?.cause, "artifact_only", "a refused submit dropped the row");
    assert.equal(facts?.refusal, `refused: ${reason}`);
    assert.equal(facts?.refusalCode, reason);
    const line = readFileSync(foremanLogPath(), "utf8").split("\n").find((entry) => entry.includes(seeded.sessionId));
    assert.ok(line, "the refused submit wrote no foreman.log line");
    assert.match(line, new RegExp(`refused=${reason}`), "a refused submit reads as a start in foreman.log");
    assert.doesNotMatch(line, / run=/);
    // The retry after a refusal wins the record again and starts the run.
    const retry = await post(seeded.sessionId, "submit", expectedFor(seeded));
    assert.equal(retry.status, 202, await retry.clone().text());
  }
});

test("a submit that throws settles the record refused, so the row returns with Submit now", async () => {
  const seeded = seed("submit-throws", { decision: RETIRED_PENDING });
  const original = workflows.enqueueSubmit;
  workflows.enqueueSubmit = (() => {
    throw new Error("store unavailable");
  }) as unknown as typeof workflows.enqueueSubmit;
  try {
    const response = await post(seeded.sessionId, "submit", expectedFor(seeded));
    assert.equal(response.status, 500);
  } finally {
    workflows.enqueueSubmit = original;
  }
  const record = readWorkflowAutoSubmit(seeded.noteKey);
  assert.equal(record?.state, "refused", "a thrown submit left the record submitting");
  assert.equal(record?.refusalCode, "submit_failed");
  const facts = project(seeded.sessionId);
  assert.equal(facts?.cause, "artifact_only", "a thrown submit hid the row");
  assert.equal(facts?.refusalCode, "submit_failed");
  const retry = await post(seeded.sessionId, "submit", expectedFor(seeded));
  assert.equal(retry.status, 202, await retry.clone().text());
});

test("Accept intent and start workflow freezes the accepted objective into the run", async () => {
  const seeded = seed("accept", { unresolvedIntent: true });
  const facts = project(seeded.sessionId);
  assert.equal(facts?.cause, "unresolved_intent");
  assert.equal(facts?.episodeKey, "intent:1:2");

  const plain = await post(seeded.sessionId, "accept-and-start", { ...expectedFor(seeded, "intent:1:2"), generation: 3 });
  assert.equal(plain.status, 409, "a stale expectation accepted the intent");
  assert.equal(registry.getGoal(seeded.sessionId)?.resolvedPromptRevision, 1);

  const response = await post(seeded.sessionId, "accept-and-start", expectedFor(seeded, "intent:1:2"));
  assert.equal(response.status, 202, await response.clone().text());
  const body = (await response.json()) as { accepted: boolean; runId: string };
  assert.equal(body.accepted, true);
  const goal = registry.getGoal(seeded.sessionId)!;
  assert.equal(goal.resolvedPromptRevision, 2, "the intent was not accepted");
  const run = workflows.store.getRun(body.runId);
  assert.ok(run);
  assert.match(JSON.stringify(run.intent), new RegExp(goal.objective!.slice(0, 20)),
    "the run did not freeze the accepted objective");
  const row = getQueueRow(seeded.noteKey);
  assert.equal(row?.promptedDecision?.outcome, "operator_submitted");

  // A retry of the request that already won answers with its run rather than a stale refusal.
  const replay = await post(seeded.sessionId, "accept-and-start", expectedFor(seeded, "intent:1:2"));
  assert.equal(replay.status, 202, await replay.clone().text());
  const replayed = (await replay.json()) as { accepted: boolean; runId: string; idempotent: boolean };
  assert.equal(replayed.runId, body.runId, "a replayed accept-and-start started a second run");
  assert.equal(replayed.idempotent, true);
});

test("a submit that loses the generation to Foreman answers generation_changed", async () => {
  const seeded = seed("route-raced");
  const session = registry.getSession(seeded.sessionId)!;
  session.instrumented = false;
  session.stateConfirmed = false;
  assert.equal(project(seeded.sessionId)?.cause, "stale_signal");
  // Foreman consumes the generation after the classification read the queue row and before the
  // compare-and-set: the classification's goal read, after the submit's queue bootstrap, sits
  // between the two.
  const originalQueue = registry.getQueue.bind(registry);
  const original = registry.getGoal.bind(registry);
  let armed = false;
  let raced = false;
  registry.getQueue = ((...args: Parameters<typeof registry.getQueue>) => {
    const queue = originalQueue(...args);
    armed = true;
    return queue;
  }) as typeof registry.getQueue;
  registry.getGoal = ((id: string) => {
    if (id === seeded.sessionId && armed && !raced) {
      raced = true;
      consumePromptedGeneration({
        noteKey: seeded.noteKey,
        sessionCwd: repo,
        generation: 1,
        episodeKey: "intent:1:1",
        ask: false,
        directHandoff: null,
        decision: { outcome: "workflow_claimed", summary: "Foreman claimed it", gaps: [] },
        now: Date.now(),
      });
    }
    return original(id);
  }) as typeof registry.getGoal;
  try {
    const response = await post(seeded.sessionId, "submit", expectedFor(seeded));
    assert.equal(response.status, 409);
    assert.equal(((await response.json()) as { code: string }).code, "generation_changed");
    assert.equal(raced, true, "the race never ran");
  } finally {
    registry.getGoal = original;
    registry.getQueue = originalQueue;
  }
});

test("a start the previous daemon never settled is refused at startup, and its retry starts the run", async () => {
  const seeded = seed("interrupted", { decision: RETIRED_PENDING });
  const facts = project(seeded.sessionId)!;
  const begun = beginWorkflowUnstartedSubmit({
    noteKey: seeded.noteKey,
    sessionCwd: repo,
    expected: expectedFor(seeded),
    cause: facts.cause,
    observedRecord: null,
    consumedOutcome: "retired",
    outcome: "operator_submitted",
    summary: "test",
    now: Date.now(),
  });
  assert.equal(begun.ok, true);
  assert.equal(project(seeded.sessionId), null, "a submitting record should hide the row");
  assert.ok(refuseInterruptedWorkflowUnstartedSubmits(Date.now()) >= 1);
  const record = readWorkflowAutoSubmit(seeded.noteKey);
  assert.equal(record?.state, "refused");
  assert.equal(record?.refusalCode, "interrupted");
  assert.equal(project(seeded.sessionId)?.refusalCode, "interrupted", "the interrupted start's row did not return");
  const retry = await post(seeded.sessionId, "submit", expectedFor(seeded));
  assert.equal(retry.status, 202, await retry.clone().text());
});

test("the run reserves the session's registered evidence like a Foreman claim", async () => {
  const seeded = seed("evidence", { decision: RETIRED_PENDING, graph: PERSONA_GRAPH });
  const staged = await workflows.stageAgentEvidence(seeded.sessionId, {
    images: [],
    commandOutputs: [{
      kind: "command",
      clientItemId: "focused-check",
      command: "node --test test/workflow-unstarted.test.ts",
      exitCode: 0,
      output: "pass 12",
      caption: "Focused tests passed",
      repositoryScope: "repo-01",
    }],
  });
  assert.equal(staged.artifacts.length, 1);
  const response = await post(seeded.sessionId, "submit", expectedFor(seeded));
  assert.equal(response.status, 202, await response.clone().text());
  const { runId } = (await response.json()) as { runId: string };
  const submission = workflows.store.listSubmissions(runId)[0]!;
  assert.deepEqual(
    workflows.store.listReservedWorkflowEvidence(submission.id).map((item) => item.id),
    staged.artifacts.map((item) => item.id),
    "the operator's submit did not carry the registered evidence",
  );
});

// ---- phase 3: Foreman's own submit, arming, Hold and the setting ----

const { armWorkflowUnstarted } = await import("../src/server/db.ts");
const { shipRecoveryMarker } = await import("../src/shared/ship-recovery.ts");
const { getForemanConfig } = await import("../src/server/foreman/config.ts");

const foremanHeaders = { ...headers, "x-mission-operation-actor": "foreman" };

async function foremanClaim(sessionId: string, expected: unknown, as: Record<string, string> = foremanHeaders) {
  return app.request(`/api/sessions/${sessionId}/workflow-unstarted/claim`, {
    method: "POST",
    headers: as,
    body: JSON.stringify({ expected }),
  });
}

async function hold(sessionId: string, expected: unknown) {
  return app.request(`/api/sessions/${sessionId}/workflow-unstarted/hold`, {
    method: "POST",
    headers,
    body: JSON.stringify({ expected }),
  });
}

/** Arm the countdown the way a delivered continuation does, with its due time `dueIn` from now. */
function arm(seeded: Seeded, dueIn: number, generation = 1, episodeKey = "intent:1:1") {
  const now = Date.now();
  const armed = armWorkflowUnstarted(seeded.noteKey, { ...expectedFor(seeded, episodeKey), generation },
    "artifact_only", now - 60_000, now + dueIn);
  assert.ok(armed, "the record did not arm");
  return armed;
}

/** Complete one more work cycle in the same episode, `agoMs` before now. */
function completeAnotherGeneration(seeded: Seeded, agoMs: number): number {
  markWorkCycleActive(seeded.noteKey, Date.now() - agoMs - 5_000);
  completeWorkCycle(seeded.noteKey, Date.now() - agoMs, Date.now() - agoMs);
  const session = registry.getSession(seeded.sessionId)!;
  session.workCycle = workCycleFor(seeded.noteKey) ?? undefined;
  session.lastActivity = Date.now() - agoMs;
  return session.workCycle!.generation;
}

async function codeOf(response: Response): Promise<string> {
  return ((await response.clone().json()) as { code?: string }).code ?? `status ${response.status}`;
}

function withConfig<T>(patch: Parameters<typeof setForemanConfig>[0], body: () => Promise<T>): Promise<T> {
  const before = getForemanConfig();
  setForemanConfig(patch);
  return body().finally(() => setForemanConfig({
    mode: before.mode,
    repoAllowlist: before.repoAllowlist,
    autoSubmitUnstartedWorkflows: before.autoSubmitUnstartedWorkflows,
  }));
}

test("the recovery claim arms the countdown, delivery re-stamps it, and a release disarms it", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_AUTO_SUBMIT_FLAG_ID, enabled: true });
  for (const delivery of ["delivered", "confirmed_undelivered"] as const) {
    const seeded = seed(`arm-${delivery}`, { decision: RETIRED_PENDING });
    const claim = {
      taskId: `unstarted-task-arm-${delivery}`,
      logicalKey: seeded.noteKey,
      generation: 1,
      episodeKey: "intent:1:1",
      decisionGeneration: 1,
      decisionOutcome: "retired" as const,
      reason: "workflow_unstarted" as const,
      attempt: 1,
      marker: shipRecoveryMarker({
        taskId: `unstarted-task-arm-${delivery}`, logicalKey: seeded.noteKey, generation: 1, reason: "workflow_unstarted", attempt: 1,
      }),
      payloadSummary: "This task's bound workflow, Ship review v1, has not started.",
      deliveryRoute: "shepherd" as const,
    };
    const before = Date.now();
    const passesBefore = stallPasses;
    const claimed = await app.request(`/api/sessions/${seeded.sessionId}/queue/ship-recovery/claim`, {
      method: "POST", headers: foremanHeaders, body: JSON.stringify(claim),
    });
    assert.equal(claimed.status, 200, await claimed.clone().text());
    assert.equal(stallPasses, passesBefore + 1, "arming did not re-read the stall rows");
    const armed = readWorkflowAutoSubmit(seeded.noteKey);
    assert.equal(armed?.state, "armed", "the claimed continuation did not arm the countdown");
    assert.ok(armed!.armedAt! >= before);
    assert.equal(armed!.dueAt, armed!.armedAt! + 60_000, "the countdown is not one quiet window");
    const facts = project(seeded.sessionId);
    assert.equal(facts?.mode, "auto");
    assert.equal(facts?.dueAt, armed!.dueAt);
    assert.match(readFileSync(foremanLogPath(), "utf8"),
      new RegExp(`unstarted-workflow event=armed origin=foreman session=${seeded.sessionId} .*cause=artifact_only`));

    const { deliveryRoute: _route, payloadSummary: _summary, ...identity } = claim;
    void _route; void _summary;
    const resolved = await app.request(`/api/sessions/${seeded.sessionId}/queue/ship-recovery/delivery`, {
      method: "POST", headers: foremanHeaders, body: JSON.stringify({ ...identity, delivery }),
    });
    assert.equal(resolved.status, 200, await resolved.clone().text());
    assert.equal(stallPasses, passesBefore + 2, "the delivery did not re-read the stall rows");
    const after = readWorkflowAutoSubmit(seeded.noteKey);
    if (delivery === "delivered") {
      assert.equal(after?.state, "armed");
      assert.ok(after!.armedAt! >= armed!.armedAt!, "delivery did not re-stamp the arming");
    } else {
      assert.equal(after, null, "a positively undelivered continuation kept its countdown");
      assert.equal(project(seeded.sessionId)?.mode, "notice");
    }
  }
});

test("Foreman's claim refuses early, held, unsettled, not Live, untrusted, setting off and flag off", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_AUTO_SUBMIT_FLAG_ID, enabled: true });
  const seeded = seed("foreman-refusals", { decision: RETIRED_PENDING });
  const expected = expectedFor(seeded);

  // Only Foreman: the operator's own request is refused here.
  assert.equal((await foremanClaim(seeded.sessionId, expected, headers)).status, 403);
  // Nothing armed yet: Foreman submits only what its continuation armed.
  assert.equal(await codeOf(await foremanClaim(seeded.sessionId, expected)), "not_armed");

  arm(seeded, 5 * 60_000);
  assert.equal(await codeOf(await foremanClaim(seeded.sessionId, expected)), "not_due");

  arm(seeded, -1_000);
  const session = registry.getSession(seeded.sessionId)!;
  session.lastActivity = Date.now() - 10_000;
  assert.equal(await codeOf(await foremanClaim(seeded.sessionId, expected)), "not_settled",
    "a session active since arming was submitted");
  session.lastActivity = Date.now() - 2 * 60_000;

  await withConfig({ mode: "dry-run" }, async () => {
    assert.equal(await codeOf(await foremanClaim(seeded.sessionId, expected)), "not_live");
  });
  await withConfig({ repoAllowlist: [] }, async () => {
    assert.equal(await codeOf(await foremanClaim(seeded.sessionId, expected)), "not_live");
  });
  await withConfig({ autoSubmitUnstartedWorkflows: false }, async () => {
    assert.equal(await codeOf(await foremanClaim(seeded.sessionId, expected)), "auto_submit_off");
    // The countdown disappears with the setting: the row is a notice again.
    const facts = project(seeded.sessionId);
    assert.equal(facts?.mode, "notice");
    assert.equal(facts?.dueAt, null);
  });
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_AUTO_SUBMIT_FLAG_ID, enabled: false });
  try {
    assert.equal((await foremanClaim(seeded.sessionId, expected)).status, 404);
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_AUTO_SUBMIT_FLAG_ID, enabled: true });
  }

  const passesBeforeHold = stallPasses;
  const held = await hold(seeded.sessionId, expected);
  assert.equal(held.status, 200, await held.clone().text());
  assert.equal(stallPasses, passesBeforeHold + 1, "Hold did not re-read the stall rows at once");
  assert.equal(await codeOf(await foremanClaim(seeded.sessionId, expected)), "held");
  assert.match(readFileSync(foremanLogPath(), "utf8"),
    new RegExp(`unstarted-workflow event=held origin=operator session=${seeded.sessionId}`));
  const facts = project(seeded.sessionId);
  assert.ok(facts?.heldAt, "the held row lost its hold");
  assert.equal(facts?.dueAt, null);
  // Every refusal left the record as the Hold wrote it, and started no run.
  assert.equal(readWorkflowAutoSubmit(seeded.noteKey)?.state, "held");
  assert.equal(workflows.store.latestRunForBinding(seeded.bindingId), null);
  // Submit now still starts it.
  const submitted = await post(seeded.sessionId, "submit", expected);
  assert.equal(submitted.status, 202, await submitted.clone().text());
});

test("Foreman's claim at the end of the countdown submits once and records auto_submitted", async () => {
  const seeded = seed("foreman-submit", { decision: RETIRED_PENDING });
  arm(seeded, -1_000);
  const first = await foremanClaim(seeded.sessionId, expectedFor(seeded));
  assert.equal(first.status, 202, await first.clone().text());
  const body = (await first.json()) as { runId: string; record: { state: string } };
  assert.equal(body.record.state, "submitted");
  const run = workflows.store.getRun(body.runId);
  assert.equal(run?.bindingId, seeded.bindingId);
  // The retired decision stands; the start is a second decision with its origin.
  assert.equal(getQueueRow(seeded.noteKey)?.promptedDecision?.outcome, "retired");
  const line = readFileSync(foremanLogPath(), "utf8").split("\n")
    .find((entry) => entry.includes(seeded.sessionId) && entry.includes("outcome=auto_submitted"));
  assert.ok(line, "Foreman's submit wrote no auto_submitted line");
  assert.match(line, /previous=retired/);
  assert.match(line, /origin=foreman/);
  assert.match(line, new RegExp(`run=${body.runId}`));

  // A replay after a lost response answers with the same run.
  const replay = await foremanClaim(seeded.sessionId, expectedFor(seeded));
  assert.equal(replay.status, 200, await replay.clone().text());
  assert.equal(((await replay.json()) as { runId: string }).runId, body.runId);
});

test("Foreman's claim loses to an operator submit already in flight", async () => {
  const seeded = seed("foreman-loses", { decision: RETIRED_PENDING });
  const armed = arm(seeded, -1_000);
  const operator = beginWorkflowUnstartedSubmit({
    noteKey: seeded.noteKey,
    sessionCwd: repo,
    expected: expectedFor(seeded),
    cause: "artifact_only",
    observedRecord: armed,
    consumedOutcome: "retired",
    outcome: "operator_submitted",
    summary: "test",
    now: Date.now(),
  });
  assert.equal(operator.ok, true);
  const claimed = await foremanClaim(seeded.sessionId, expectedFor(seeded));
  assert.equal(claimed.status, 409);
  assert.equal(await codeOf(claimed), "submit_in_progress");
  // And the database alone: a Foreman compare-and-set never moves a record that is not armed.
  const lost = beginWorkflowUnstartedSubmit({
    noteKey: seeded.noteKey,
    sessionCwd: repo,
    expected: expectedFor(seeded),
    cause: "artifact_only",
    observedRecord: armed,
    consumedOutcome: "retired",
    outcome: "auto_submitted",
    summary: "test",
    now: Date.now(),
  });
  assert.deepEqual(lost, { ok: false, reason: "record_changed" });
});

test("the countdown carries to a later generation of the episode; Hold persists in it and a new episode clears it", async () => {
  const seeded = seed("episode", { decision: RETIRED_PENDING });
  const first = arm(seeded, 30_000);
  // The continuation's own turn completed a new generation, which Foreman has not judged.
  const generation = completeAnotherGeneration(seeded, 90_000);
  assert.equal(generation, 2);
  registry.getSession(seeded.sessionId)!.instrumented = true;
  const later = project(seeded.sessionId);
  assert.equal(later?.generation, 2);
  assert.equal(later?.mode, "auto", "the armed episode did not carry to the later generation");
  assert.equal(later?.dueAt, Math.max(first.dueAt!, registry.getSession(seeded.sessionId)!.workCycle!.completedAt! + 60_000));

  const expected2 = { ...expectedFor(seeded), generation: 2 };
  const held = await hold(seeded.sessionId, expected2);
  assert.equal(held.status, 200, await held.clone().text());
  // A third generation in the same episode is still held.
  completeAnotherGeneration(seeded, 80_000);
  const third = project(seeded.sessionId);
  assert.equal(third?.generation, 3);
  assert.ok(third?.heldAt, "the Hold did not persist across a generation of the same episode");
  assert.equal(third?.dueAt, null);
  assert.equal(armWorkflowUnstarted(seeded.noteKey, { ...expected2, generation: 3 }, "unknown_skip", Date.now(), Date.now() + 60_000),
    null, "a held episode was armed again");

  // A new accepted human prompt opens a new episode: the Hold does not reach it.
  registry.upsertGoal(seeded.sessionId, { objectiveVersion: 2, promptRevision: 2, resolvedPromptRevision: 2 });
  completeAnotherGeneration(seeded, 70_000);
  const fresh = project(seeded.sessionId);
  assert.equal(fresh?.episodeKey, "intent:2:2");
  assert.equal(fresh?.heldAt, null, "the Hold reached a new episode");
  assert.ok(armWorkflowUnstarted(seeded.noteKey, { ...expectedFor(seeded, "intent:2:2"), generation: fresh!.generation },
    "unknown_skip", Date.now(), Date.now() + 60_000), "a new episode could not arm");
});

test("a refused Submit now after a Hold keeps the Hold for the rest of the episode", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_AUTO_SUBMIT_FLAG_ID, enabled: true });
  const seeded = seed("hold-refused", { decision: RETIRED_PENDING });
  const expected = expectedFor(seeded);
  arm(seeded, 30_000);
  const held = await hold(seeded.sessionId, expected);
  assert.equal(held.status, 200, await held.clone().text());
  const heldAt = readWorkflowAutoSubmit(seeded.noteKey)!.heldAt;
  assert.ok(heldAt);

  // The operator's Submit now over the held record wins, then its start is refused.
  const begun = beginWorkflowUnstartedSubmit({
    noteKey: seeded.noteKey,
    sessionCwd: repo,
    expected,
    cause: "artifact_only",
    observedRecord: readWorkflowAutoSubmit(seeded.noteKey),
    consumedOutcome: "retired",
    outcome: "operator_submitted",
    summary: "test",
    now: Date.now(),
  });
  assert.equal(begun.ok, true);
  const refused = settleWorkflowUnstartedSubmit(seeded.noteKey, expected,
    { state: "refused", refusal: "A run is already open.", refusalCode: "run_active" }, Date.now());
  assert.equal(refused?.state, "refused");
  assert.equal(refused?.heldAt, heldAt, "the refused start dropped the Hold");

  // The row shows both the refusal and the Hold, with no countdown, and Foreman stays refused.
  const facts = project(seeded.sessionId);
  assert.equal(facts?.heldAt, heldAt, "the refused row lost its Hold");
  assert.equal(facts?.dueAt, null);
  assert.equal(facts?.refusal, "A run is already open.");
  assert.equal(await codeOf(await foremanClaim(seeded.sessionId, expected)), "held");
  // A repeated Hold answers with the standing one and writes nothing.
  assert.equal((await hold(seeded.sessionId, expected)).status, 200);
  assert.equal(readWorkflowAutoSubmit(seeded.noteKey)?.state, "refused");

  // A later generation of the same episode is still held: nothing arms it again.
  const generation = completeAnotherGeneration(seeded, 90_000);
  registry.getSession(seeded.sessionId)!.instrumented = true;
  const later = project(seeded.sessionId);
  assert.equal(later?.generation, generation);
  assert.equal(later?.heldAt, heldAt, "the Hold did not reach the next generation after a refusal");
  assert.equal(armWorkflowUnstarted(seeded.noteKey, { ...expected, generation }, "unknown_skip", Date.now(), Date.now() + 60_000),
    null, "a held episode was armed again after a refused Submit now");

  // A Submit now for that later generation, refused too, still carries the episode's Hold.
  const expectedLater = { ...expected, generation };
  const laterBegun = beginWorkflowUnstartedSubmit({
    noteKey: seeded.noteKey,
    sessionCwd: repo,
    expected: expectedLater,
    cause: "unknown_skip",
    observedRecord: readWorkflowAutoSubmit(seeded.noteKey),
    consumedOutcome: null,
    outcome: "operator_submitted",
    summary: "test",
    now: Date.now(),
  });
  assert.equal(laterBegun.ok, true, JSON.stringify(laterBegun));
  assert.equal(laterBegun.ok && laterBegun.record.heldAt, heldAt, "a later generation's submit dropped the Hold");
  const laterRefused = settleWorkflowUnstartedSubmit(seeded.noteKey, expectedLater,
    { state: "refused", refusal: "A run is already open.", refusalCode: "run_active" }, Date.now());
  assert.equal(laterRefused?.heldAt, heldAt);
  assert.equal(armWorkflowUnstarted(seeded.noteKey, { ...expected, generation: generation + 1 }, "unknown_skip", Date.now(), Date.now() + 60_000),
    null, "the next generation armed after a later refused Submit now");
});

test("Foreman reads one view per bound session, with the auto-submit authority it needs", async () => {
  const seeded = seed("view", { decision: RETIRED_PENDING });
  const response = await app.request("/api/workflow-unstarted", { headers: foremanHeaders });
  assert.equal(response.status, 200);
  const { items } = (await response.json()) as { items: { sessionId: string; autoBound: boolean; result: { cause: string; workflowName: string } | null }[] };
  const view = items.find((item) => item.sessionId === seeded.sessionId);
  assert.equal(view?.autoBound, true);
  assert.equal(view?.result?.cause, "artifact_only");
  assert.equal(view?.result?.workflowName, "Ship review");
  await withConfig({ autoSubmitUnstartedWorkflows: false }, async () => {
    const off = (await (await app.request("/api/workflow-unstarted", { headers: foremanHeaders })).json()) as { items: { sessionId: string; autoBound: boolean }[] };
    assert.equal(off.items.find((item) => item.sessionId === seeded.sessionId)?.autoBound, false);
  });
});

test("each wrapper that moves the record tells onRecordChanged itself, and a write that changes nothing does not", () => {
  // The rows are drawn from the record, which emits no registry event. The wrappers own telling
  // the daemon so, rather than each route remembering to: these calls go through no route.
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOW_AUTO_SUBMIT_FLAG_ID, enabled: true });
  const seeded = seed("record-changed", { decision: RETIRED_PENDING });
  let changes = 0;
  const deps = { registry, workflows, onRecordChanged: () => { changes += 1; } };
  const sent = { reason: "workflow_unstarted" as const, generation: 1, episodeKey: "intent:1:1" };

  assert.ok(armUnstartedAfterRecoveryClaim(deps, seeded.sessionId, sent), "the continuation did not arm");
  assert.equal(changes, 1, "arming did not report the change");
  assert.equal(armUnstartedAfterRecoveryClaim(deps, seeded.sessionId, { ...sent, reason: "idle_no_changes" as never }), null);
  assert.equal(changes, 1, "a claim for another reason reported a change it did not make");

  const session = registry.getSession(seeded.sessionId)!;
  assert.equal(settleUnstartedArmDelivery(deps, session, { ...sent, delivery: "delivered" }), true);
  assert.equal(changes, 2, "the delivery re-stamp did not report the change");

  const expected = expectedFor(seeded);
  assert.equal(holdUnstartedWorkflow(deps, seeded.sessionId, expected).ok, true);
  assert.equal(changes, 3, "Hold did not report the change");
  assert.equal(holdUnstartedWorkflow(deps, seeded.sessionId, expected).ok, true);
  assert.equal(changes, 3, "a repeated Hold changed nothing and still reported");

  const submitted = submitUnstartedWorkflow(deps, seeded.sessionId, expected, "operator");
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal(changes, 4, "the submit did not report its settled record");
});
