// What is at stake: a judge's cost was recorded as "a judge ran", so nobody could ask which
// judge, for which workflow, in which round, or what it decided. These tests hold three things:
// a new judge call says all of it exactly once, a verdict is counted once per finished review,
// and a past call is only named when the workflow history leaves a single answer.
import { after, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { LlmRunner } from "../src/shared/llm.ts";
import type { PublishedWorkflowGraph } from "../src/shared/workflow.ts";
import { spendContextOf } from "../src/shared/llm-spend.ts";
import { settleRepositoryArtifacts } from "./helpers/repository-artifacts.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-judge-spend-");
process.env.MISSION_HOME = home;

const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { closeDb, deleteAppConfig, openDb, recordAutomationUsage, replaceSessionWorkEpisode } = await import("../src/server/db.ts");
const { reportLlmSpend, setLlmSpendSink } = await import("../src/server/llm/spend.ts");
const { recordSpendReport } = await import("../src/server/spend-ledger.ts");
const { WorkflowEngine } = await import("../src/server/workflows/engine.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { Registry } = await import("../src/server/registry.ts");
const { matchPastJudgeSpend } = await import("../src/server/workflows/past-judge-spend.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { DEFAULT_WORKFLOW_POLICY } = await import("../src/shared/workflow.ts");
const { audit, capture, localExecutor, repository, seed } = await import("./helpers/local-inspector-accounting-fixture.ts");

const restoreSink = setLlmSpendSink(recordSpendReport);
after(async () => {
  setLlmSpendSink(restoreSink);
  await settleRepositoryArtifacts();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  openDb().exec("DELETE FROM usage_ledger; DELETE FROM spend_context; DELETE FROM workflow_llm_calls");
  deleteAppConfig(APP_CONFIG_ENTRIES.pastJudgeSpendCursor);
});

const judge = {
  sourcePersonaId: "persona-1", sourceRevision: 1, name: "Careful judge", description: "",
  guidanceMarkdown: "Review", runner: "codex" as const, model: "fake-model",
};
const graph = (repositoryAccess?: "read"): PublishedWorkflowGraph => ({
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "p", kind: "persona", position: { x: 1, y: 0 }, persona: { ...judge, ...(repositoryAccess ? { repositoryAccess } : {}) } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 2, y: 0 } },
  ],
  edges: [
    { id: "s-p", source: "session", sourcePort: "submitted", target: "p", targetPort: "activate" },
    { id: "p-pass", source: "p", sourcePort: "pass", target: "end", targetPort: "terminal" },
    { id: "p-fail", source: "p", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
});
const pass = { verdict: "pass", summary: "Approved", confidence: 0.9, approvalDetails: { reason: "Intent is met", evidence: [] } };
const fail = {
  verdict: "fail", summary: "Needs repair", confidence: 0.9,
  requestedChanges: [{ basis: "substantive", title: "Fix it", rationale: "Intent is not met",
    evidence: [{ kind: "goal", quote: "Review the submitted change" }] }],
};
const execution = () => ({
  runner: { id: "codex" as const, source: "config" as const, unknown: null },
  model: { id: "gpt-5.6-sol", source: "config" as const },
});

async function finished(id: string, store: ReturnType<typeof seed>, states = ["completed", "waiting_for_session"]) {
  const until = performance.now() + 10_000;
  while (!states.includes(store.getRun(`run-${id}`)!.status)) {
    if (performance.now() > until) throw new Error(`run ${id} is ${store.getRun(`run-${id}`)!.status}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function contexts() {
  return openDb().prepare("SELECT * FROM spend_context ORDER BY run_id").all().map((row) => ({ ...row }));
}

/** A tool-less provider that reports its spend as the real ones do. */
function reportingRunner(replies: unknown[]): LlmRunner {
  let calls = 0;
  return {
    id: "codex", label: "fake", runInThread: null, structuredOutput: null, sandbox: null,
    price: () => null, litter: null, killLiveRuns() {},
    async run(_prompt, opts = {}) {
      const call = ++calls;
      reportLlmSpend({
        role: opts.role!, runner: "codex", runId: `provider-run-${call}`, ts: Date.now(),
        models: [{ modelId: opts.model!, input: 10, output: 5, reasoningOutput: 0, cacheRead: 0, cacheWrite: 0, reportedCostUsd: null }],
        ...spendContextOf(opts),
      });
      const reply = replies[call - 1];
      return typeof reply === "string" ? reply : JSON.stringify(reply);
    },
  };
}

for (const [verdict, reply] of [["pass", pass], ["fail", fail]] as const)
test(`a judge that retries once and says ${verdict} records two runs and one verdict`, async () => {
  const id = `direct-${verdict}`;
  const store = seed(id, "/repo", graph());
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => reportingRunner(["not json", reply]), resolveExecution: execution,
  });
  engine.start();
  engine.activateSubmission(`submission-${id}`);
  await finished(id, store);
  await engine.stop();

  const attempt = store.latestAttemptForNode(`submission-${id}`, "p")!;
  const calls = store.listLlmCallPage(`run-${id}`).items.toSorted((a, b) => a.attempt - b.attempt);
  assert.deepEqual(calls.map((call) => call.state), ["failed", "succeeded"]);
  assert.deepEqual(contexts(), calls.map((call, index) => ({
    role: "workflow:persona", run_id: `provider-run-${index + 1}`, link: "exact",
    task_id: null, conversation_key: `note-${id}`, pr_url: null, workflow_id: `workflow-${id}`, workflow_name: `Review ${id}`,
    workflow_run_id: `run-${id}`, round: 1, attempt_id: attempt.id, judge_key: "persona-1",
    judge_name: "Careful judge", job: null, verdict: index === 1 ? verdict : null, call_id: call.id,
  })));
});

test("a judge of a session with no task still records the session's pull request", async () => {
  const id = "no-task";
  const prUrl = "https://github.com/example/repo/pull/7";
  const store = seed(id, "/repo", graph());
  replaceSessionWorkEpisode({
    episodeId: "episode-1", sessionId: `session-${id}`, agentSessionId: "agent-1", branch: "work", prUrl,
    prHeadSha: null, mergedAt: null, promptedAt: null, awaitingAgentRebind: false, rebindFromTranscriptPath: null,
    startedAt: 1, updatedAt: 1,
  });
  const engine = new WorkflowEngine(store, () => {}, { runnerFor: () => reportingRunner([pass]), resolveExecution: execution });
  engine.start();
  engine.activateSubmission(`submission-${id}`);
  await finished(id, store);
  await engine.stop();
  assert.deepEqual(contexts().map((row) => [row.task_id, row.pr_url, row.verdict]), [[null, prUrl, "pass"]]);

  // Another checkout's review must not claim the pull request of the session's own.
  openDb().prepare("UPDATE workflow_bindings SET repo_root = '/other' WHERE id = ?").run(`binding-${id}`);
  assert.equal(store.spendLinks(store.getRun(`run-${id}`)!, 1).prUrl, undefined);
});

test("a correction that continues the judge's conversation is charged to its own call, with the verdict", async () => {
  const id = "resumed-correction";
  const store = seed(id, "/repo", graph());
  // Too long to quote back, so the correction goes to the conversation that already holds them.
  const oversized = {
    ...pass, approvalDetails: { reason: "Intent is met", evidence: [0, 1].map((index) => (
      { kind: "artifact", path: String(index).repeat(6500), quote: "ok" })) },
  };
  const reporting = reportingRunner([oversized, pass]);
  const conversation = randomUUID();
  const resumed: (string | undefined)[] = [];
  const run: LlmRunner["run"] = (prompt, opts) => {
    opts?.reviewConversation?.capture?.(conversation);
    resumed.push(opts?.reviewConversation?.resume);
    return reporting.run(prompt, opts);
  };
  // As the Codex runner does: a resumed call is recorded only once its client is ready to launch.
  const runner: LlmRunner = {
    ...reporting, run,
    withReviewResumeStart: (start) => async (prompt, opts) => { start(); return run(prompt, opts); },
  };
  const engine = new WorkflowEngine(store, () => {}, { runnerFor: () => runner, resolveExecution: execution });
  engine.start();
  engine.activateSubmission(`submission-${id}`);
  await finished(id, store, ["completed", "waiting_for_session", "blocked"]);
  await engine.stop();

  assert.deepEqual(resumed, [undefined, conversation]);
  const calls = store.listLlmCallPage(`run-${id}`).items.toSorted((a, b) => a.attempt - b.attempt);
  assert.deepEqual(calls.map((call) => call.state), ["failed", "succeeded"]);
  assert.deepEqual(contexts().map(({ run_id, call_id, verdict }) => ({ run_id, call_id, verdict })), [
    { run_id: "provider-run-1", call_id: calls[0]!.id, verdict: null },
    { run_id: "provider-run-2", call_id: calls[1]!.id, verdict: "pass" },
  ]);
});

test("a judge skipped at its repair limit is still recorded as the fail it gave", async () => {
  const id = "skipped-fail";
  const store = seed(id, "/repo", graph());
  openDb().prepare("UPDATE workflow_bindings SET judge_repair_policy_json = ? WHERE id = ?")
    .run(JSON.stringify({ maxRounds: 1, exhaustion: "skip" }), `binding-${id}`);
  const engine = new WorkflowEngine(store, () => {}, {
    runnerFor: () => runner, resolveExecution: execution,
    workflowPolicy: () => ({ ...DEFAULT_WORKFLOW_POLICY, skipPassedJudges: false }),
  });
  const runner = reportingRunner([fail, fail]);
  engine.start();
  engine.activateSubmission(`submission-${id}`);
  await finished(id, store);
  const first = store.getSubmission(`submission-${id}`)!;
  store.createRepairSubmission({
    id: `repair-${id}`, runId: `run-${id}`, round: 2, triggerSource: "manual", triggerKey: `repair:${id}`,
    context: {}, evidence: {}, now: Date.now(),
  });
  store.updateSubmissionCapture(`repair-${id}`, {
    context: first.context!, evidence: first.evidence!, fingerprint: "repair", status: "running",
  }, Date.now());
  engine.activateSubmission(`repair-${id}`);
  await finished(id, store, ["completed"]);
  await engine.stop();
  assert.partialDeepStrictEqual(store.latestAttemptForNode(`repair-${id}`, "p")?.verdict, { verdict: "pass" });
  assert.deepEqual(contexts().map(({ round, verdict }) => ({ round, verdict })), [
    { round: 1, verdict: "fail" }, { round: 2, verdict: "fail" },
  ]);
});

test("a judge with repository access reports its spend once per workload", async (t: TestContext) => {
  applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: false }));
  const id = "repository-judge";
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const store = seed(id, source.repo, graph("read"));
  await capture(store, `submission-${id}`, source);
  const executor = localExecutor(store, async (launch) => {
    assert.ok(!("spendContext" in launch.request), "links never enter the workload");
    await audit(launch);
    return { verdict: pass, usage: { input_tokens: 120, output_tokens: 40 }, providerRunId: "thread-1" };
  });
  const engine = new WorkflowEngine(store, () => {}, { repositoryExecutor: executor, resolveExecution: execution });
  engine.start();
  engine.activateSubmission(`submission-${id}`);
  await finished(id, store);
  await engine.stop();
  const ledger = openDb().prepare("SELECT note_key, window_end_ns, input, output FROM usage_ledger").all();
  assert.deepEqual(ledger.map((row) => ({ ...row })), [
    { note_key: "workflow:persona", window_end_ns: "thread-1", input: 120, output: 40 },
  ]);
  assert.partialDeepStrictEqual(contexts(), [{
    role: "workflow:persona", run_id: "thread-1", link: "exact", workflow_id: `workflow-${id}`,
    round: 1, judge_key: "persona-1", judge_name: "Careful judge", verdict: "pass",
  }]);
});

// ---- Past runs ----

const PAST = 1_700_000_000_000;

function pastWorkflow(id: string) {
  const store = seed(id, "/repo", graph());
  let count = 0;
  return {
    store,
    /** One finished review as an older build left it. */
    review(finishedAt: number, over: { runner?: "claude" | "codex"; model?: string; verdict?: object; output?: object; state?: "succeeded" | "failed" } = {}) {
      const attemptId = `attempt-${id}-${++count}`, callId = `call-${id}-${count}`;
      store.insertAttempt({
        id: attemptId, submissionId: `submission-${id}`, nodeId: "p", attempt: count, state: "running",
        persona: judge, inputFingerprint: "frozen", now: finishedAt - 10,
      });
      store.insertLlmCall({
        id: callId, runId: `run-${id}`, submissionId: `submission-${id}`, nodeAttemptId: attemptId,
        purpose: "persona_review", runner: over.runner ?? "claude", model: over.model ?? "claude-opus-5",
        attempt: 1, state: "running", startedAt: finishedAt - 10, finishedAt: null, durationMs: null,
        inputBytes: 1, outputBytes: 0, costUsd: null, errorCode: null,
      });
      const state = over.state ?? "succeeded";
      store.finishLlmCall(callId, state, 1, null, finishedAt);
      store.finishAttempt(attemptId, state === "succeeded"
        ? { state: "completed", verdict: (over.verdict ?? pass) as never, output: (over.output ?? {}) as never }
        : { state: "error", error: "failed" }, finishedAt);
      return { attemptId, callId };
    },
  };
}

function pastCharge(runId: string, ts: number, agent = "claude", modelId = "claude-opus-5") {
  recordAutomationUsage({
    role: "workflow:persona", agent, runId, ts,
    models: [{ modelId, input: 1, output: 1, reasoningOutput: 0, cacheRead: 0, cacheWrite: 0, costUsd: 1, basis: "reported", pricingVersion: "" }],
  });
}

test("a past run with one possible call is matched to its judge, round and verdict", async () => {
  const past = pastWorkflow("past-one");
  const { attemptId, callId } = past.review(PAST + 2, { verdict: fail });
  pastCharge("one", PAST);
  assert.deepEqual(await matchPastJudgeSpend(past.store), { matched: 1, unmatched: 0 });
  assert.deepEqual(contexts(), [{
    role: "workflow:persona", run_id: "one", link: "matched", task_id: null,
    conversation_key: "note-past-one", pr_url: null, workflow_id: "workflow-past-one", workflow_name: "Review past-one",
    workflow_run_id: "run-past-one", round: 1, attempt_id: attemptId, judge_key: "persona-1",
    judge_name: "Careful judge", job: null, verdict: "fail", call_id: callId,
  }]);
});

test("a restart matches past runs before retention deletes the history that names them", async () => {
  const id = "past-expired";
  const past = pastWorkflow(id);
  // Older than workflow history is kept, and newer than the ledger's own limit.
  const at = Date.now() - 31 * 86_400_000;
  past.review(at + 5);
  pastCharge("expired", at);
  openDb().prepare("UPDATE workflow_runs SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ?")
    .run(at + 10, at + 10, `run-${id}`);
  const registry = new Registry();
  registry.applyDiscovery([]);
  const manager = new WorkflowManager(registry, past.store);
  try {
    manager.start();
    await manager.settleBackgroundWork();
  } finally { await manager.stop(); }
  assert.equal(past.store.getRun(`run-${id}`), null, "the run was old enough to be cleaned up");
  assert.partialDeepStrictEqual(contexts(), [
    { run_id: "expired", link: "matched", workflow_id: `workflow-${id}`, judge_name: "Careful judge", verdict: "pass" },
  ]);
});

test("a past run with no possible call keeps no judge", async () => {
  const past = pastWorkflow("past-none");
  past.review(PAST - 1);
  past.review(PAST + 51);
  past.review(PAST + 2, { runner: "codex" });
  pastCharge("none", PAST);
  assert.deepEqual(await matchPastJudgeSpend(past.store), { matched: 0, unmatched: 1 });
  assert.deepEqual(contexts(), []);
});

test("several possible calls are told apart by model, and otherwise left alone", async () => {
  const past = pastWorkflow("past-several");
  past.review(PAST + 2, { model: "claude-haiku-4-5" });
  const own = past.review(PAST + 3);
  pastCharge("by-model", PAST);
  past.review(PAST + 10_002);
  past.review(PAST + 10_003);
  pastCharge("ambiguous", PAST + 10_000);
  assert.deepEqual(await matchPastJudgeSpend(past.store), { matched: 1, unmatched: 1 });
  assert.deepEqual(contexts().map(({ run_id, call_id }) => ({ run_id, call_id })), [{ run_id: "by-model", call_id: own.callId }]);
});

test("two past runs never share one call", async () => {
  const past = pastWorkflow("past-rivals");
  past.review(PAST + 5);
  pastCharge("first", PAST);
  pastCharge("second", PAST + 1);
  assert.deepEqual(await matchPastJudgeSpend(past.store), { matched: 0, unmatched: 2 });
});

test("only an accepted past call carries a verdict, and a skipped judge keeps its own", async () => {
  const past = pastWorkflow("past-verdicts");
  past.review(PAST + 1, { state: "failed" });
  past.review(PAST + 1_001, { verdict: pass, output: { judgeRepairSkip: 1, originalVerdict: fail } });
  pastCharge("a-failed-call", PAST);
  pastCharge("b-skipped-judge", PAST + 1_000);
  await matchPastJudgeSpend(past.store);
  assert.deepEqual(contexts().map(({ run_id, verdict }) => ({ run_id, verdict })), [
    { run_id: "a-failed-call", verdict: null }, { run_id: "b-skipped-judge", verdict: "fail" },
  ]);
});

test("two answered calls in one past review put its verdict on the last", async () => {
  const past = pastWorkflow("past-two-answers");
  const { attemptId } = past.review(PAST + 1, { verdict: fail });
  past.store.insertLlmCall({
    id: "accepted", runId: "run-past-two-answers", submissionId: "submission-past-two-answers", nodeAttemptId: attemptId,
    purpose: "persona_review", runner: "claude", model: "claude-opus-5",
    attempt: 2, state: "running", startedAt: PAST + 900, finishedAt: null, durationMs: null,
    inputBytes: 1, outputBytes: 0, costUsd: null, errorCode: null,
  });
  past.store.finishLlmCall("accepted", "succeeded", 1, null, PAST + 1_001);
  pastCharge("a-turned-down", PAST);
  pastCharge("b-accepted", PAST + 1_000);
  await matchPastJudgeSpend(past.store);
  assert.deepEqual(contexts().map(({ run_id, attempt_id, verdict }) => ({ run_id, attempt_id, verdict })), [
    { run_id: "a-turned-down", attempt_id: attemptId, verdict: null },
    { run_id: "b-accepted", attempt_id: attemptId, verdict: "fail" },
  ]);
});

test("matching resumes from its cursor, and a second pass writes nothing", async () => {
  const past = pastWorkflow("past-resume");
  // More than one batch, so the cursor is saved part way.
  for (let index = 0; index < 130; index++) {
    past.review(PAST + index * 1_000 + 1);
    pastCharge(`run-${String(index).padStart(3, "0")}`, PAST + index * 1_000);
  }
  assert.deepEqual(await matchPastJudgeSpend(past.store), { matched: 130, unmatched: 0 });
  const before = contexts();
  assert.deepEqual(await matchPastJudgeSpend(past.store), { matched: 0, unmatched: 0 });
  assert.deepEqual(contexts(), before);

  // A stopped pass leaves a cursor and no more. Only what lies past it is looked at again.
  openDb().exec("DELETE FROM spend_context");
  openDb().prepare("UPDATE app_config SET value = ? WHERE key = ?")
    .run(JSON.stringify({ ts: PAST + 99_000, runId: "run-099" }), APP_CONFIG_ENTRIES.pastJudgeSpendCursor.key);
  assert.deepEqual(await matchPastJudgeSpend(past.store), { matched: 30, unmatched: 0 });
  assert.equal(contexts()[0]?.run_id, "run-100");
});
