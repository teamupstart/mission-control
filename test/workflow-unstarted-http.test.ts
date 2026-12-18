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
const { unstartedProjections } = await import("../src/server/workflow-unstarted.ts");
const { unstartedRequestId } = await import("../src/shared/workflow-unstarted.ts");
const { fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");

openDb();
const registry = new Registry();
const personas = new PersonaManager(registry);
// Context compaction is a model call; the fallback context keeps this suite off the network.
const workflows = new WorkflowManager(registry, personas.store, {
  compactContext: async (raw) => fallbackWorkflowContext(raw, "test fallback"),
});
const app = buildApp({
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
