import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// What is at stake: which provider a background job SPAWNS on, and whether the row written
// about that call names the same one.
//
// Both halves used to be trivially true because there was one answer for the whole app. With
// a provider per job they are two separate claims, and the second fails silently: a caller
// that re-derives its label from `llmRunnerChoice` prints the app-wide provider next to a call
// that ran on the job's own. Nothing in the product contradicts it - the ledger simply says
// Claude about a Codex call, forever, on every installation that set an override.
//
// So this file asserts the pair from both ends. `runJob` and `runJobStructured` hand back what
// they used, and what they hand back is what they actually spawned with - asserted with an
// override SET, because with none set the wrong answer and the right one coincide and a test
// that only covers the default case cannot see the bug at all.

const home = tempDir("mission-llm-exec-");
// Set before importing anything that resolves the state dir.
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { setLlmConfig } = await import("../src/server/llm/config.ts");
const { LLM_RUNNERS } = await import("../src/server/llm/index.ts");
const { runJob, runJobStructured } = await import("../src/server/llm/jobs.ts");
const { configureClaudeRunnerTransport } = await import("../src/server/llm/claude.ts");
const { setLlmSpendSink } = await import("../src/server/llm/spend.ts");
const { recordSpendReport } = await import("../src/server/spend-ledger.ts");
const { LLM_JOB_SPECS, LLM_JOB_SPEND_ROLES } = await import("../src/shared/llm-jobs.ts");
const { isBackgroundSpendRole, LLM_SPEND_ROLE_LABELS } = await import("../src/shared/llm-spend.ts");
const { LLM_RUNNER_IDS } = await import("../src/shared/llm.ts");
const { compactWorkflowContext } = await import("../src/server/workflows/context.ts");
import type { ThinkingLevel } from "../src/shared/types.ts";
import type { ClaudeSdkMessage } from "../src/server/harness/claude/sdk-types.ts";
import type { LlmRunnerId, LlmRunOptions } from "../src/shared/llm.ts";
import type { LlmJobId } from "../src/shared/llm-jobs.ts";
import type { RawWorkflowContext } from "../src/server/workflows/context.ts";
import { tempDir } from "./temp-root.mjs";


/** What each runner was actually asked to spawn, in call order. */
let spawned: { runner: LlmRunnerId; model: string | undefined }[] = [];
let timeouts: (number | undefined)[] = [];
let efforts: (ThinkingLevel | undefined)[] = [];
/** What each call told its runner to record the spend against. */
let spend: Pick<LlmRunOptions, "role" | "spendContext">[] = [];
/** What the next `run` on any runner replies with. */
let reply = "";

const originals = new Map(LLM_RUNNER_IDS.map((id) => [id, LLM_RUNNERS[id].run]));

beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
  for (const job of Object.values(LLM_JOB_SPECS)) delete process.env[job.envVar];
  delete process.env.MISSION_LLM_RUNNER;
  spawned = [];
  timeouts = [];
  efforts = [];
  spend = [];
  reply = "";
  // Stubbed per runner rather than through one shared fake, because the whole question here
  // is WHICH runner was reached, and a single fake standing in for both cannot answer it.
  for (const id of LLM_RUNNER_IDS) {
    LLM_RUNNERS[id].run = async (_prompt, opts) => {
      spawned.push({ runner: id, model: opts?.model });
      timeouts.push(opts?.timeoutMs);
      efforts.push(opts?.effort);
      spend.push({ role: opts?.role, spendContext: opts?.spendContext });
      return reply;
    };
  }
});

after(() => {
  for (const [id, run] of originals) LLM_RUNNERS[id].run = run;
});
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

test("runJob spawns on the job's own provider and reports the pair it used", async () => {
  setLlmConfig({ runner: "claude", runners: { "away-digest": "codex" } });
  reply = "the fleet did some things";

  const result = await runJob("away-digest", "prompt");

  assert.equal(result.text, "the fleet did some things");
  assert.deepEqual(spawned, [{ runner: "codex", model: "gpt-6-luna" }]);
  // The reported pair is the SPAWNED pair, not a second resolution of the same config.
  assert.deepEqual(result.execution, { runner: "codex", model: "gpt-6-luna" });
});

test("the reported pair is the POST-GUARD one when a fallback was substituted", async () => {
  // The one thing only the callee knows. A caller re-deriving its label would print the id
  // that was refused rather than the one that ran.
  setLlmConfig({ runners: { goal: "codex" }, models: { goal: "claude-sonnet-5" } });
  reply = '{"title":"x"}';

  const result = await runJob("goal", "prompt");

  assert.deepEqual(spawned, [{ runner: "codex", model: "gpt-6-luna" }]);
  assert.deepEqual(result.execution, { runner: "codex", model: "gpt-6-luna" });
});

test("background effort uses the provider default when unsupported", async () => {
  setLlmConfig({
    runners: { goal: "codex" },
    models: { goal: "gpt-5.6-test" },
    efforts: { goal: "max" },
  });
  await runJob("goal", "unsupported");
  assert.deepEqual(efforts, [undefined]);

  setLlmConfig({ models: { goal: "gpt-6-luna" } });
  const result = await runJob("goal", "supported");
  assert.equal(efforts.at(-1), "max");
  assert.equal(result.execution.effort, "max");

  setLlmConfig({ efforts: { goal: null } });
  await runJob("goal", "provider default");
  assert.equal(efforts.at(-1), undefined);
});

test("structured-job retries reuse the effort chosen on the first attempt", async () => {
  setLlmConfig({ runners: { "task-title": "codex" }, efforts: { "task-title": "low" } });
  await runJobStructured("task-title", "prompt", () => {
    setLlmConfig({ efforts: { "task-title": "high" } });
    return null;
  }, "Title");
  assert.deepEqual(efforts, ["low", "low"]);

  await runJob("task-title", "new call");
  assert.equal(efforts.at(-1), "high");
});

test("every background job's calls are recorded under that job, by both entry points", async () => {
  for (const job of Object.keys(LLM_JOB_SPECS) as LlmJobId[]) {
    const role = LLM_JOB_SPEND_ROLES[job];
    assert.equal(role, `job:${job}`);
    assert.ok(isBackgroundSpendRole(role) && LLM_SPEND_ROLE_LABELS[role], role);
    spend = [];
    // One job runs only on a provider its caller names, which the plain entry point cannot take.
    const plain = !LLM_JOB_SPECS[job].originalProviderOnly;
    if (plain) await runJob(job, "prompt");
    await runJobStructured(job, "prompt", () => null, "Reply", { runner: "claude", spendContext: { taskId: "task-1" } });
    assert.deepEqual(spend, [
      ...(plain ? [{ role, spendContext: { job } }] : []),
      // The parse retry is a second provider call, and a second charge for the same work.
      { role, spendContext: { job, taskId: "task-1" } },
      { role, spendContext: { job, taskId: "task-1" } },
    ]);
  }
});

const TitleSchema = z.object({ title: z.string() });

test("each provider call of a job makes one ledger charge, through the real runner", async (t) => {
  LLM_RUNNERS.claude.run = originals.get("claude")!;
  const replies = ["not json at all", '{"title":"named"}'];
  let calls = 0;
  t.after(configureClaudeRunnerTransport(() => "sdk", {
    executable: async () => "/fake/bin/claude",
    env: () => ({ PATH: "/usr/bin" }),
    query: async () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "result", subtype: "success", is_error: false, result: replies[calls]!,
          session_id: `title-run-${++calls}`, total_cost_usd: 0.01,
          modelUsage: { "claude-haiku-5-5": {
            inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.01,
          } },
        } as ClaudeSdkMessage;
      },
    }),
  }));
  // The daemon's own sink, with each report delivered twice as a retried one would be.
  const previous = setLlmSpendSink((report) => { recordSpendReport(report); recordSpendReport(report); });
  t.after(() => setLlmSpendSink(previous));

  const result = await runJobStructured<typeof TitleSchema>(
    "task-title", "prompt",
    (raw) => { try { return TitleSchema.parse(JSON.parse(raw)); } catch { return null; } },
    "Title", { spendContext: { taskId: "task-1" } },
  );

  assert.equal(result.kind, "ok");
  assert.equal(calls, 2, "the reply that did not parse was asked again");
  const charges = openDb().prepare(`SELECT note_key, window_end_ns AS run, cost_usd, job, task_id
    FROM usage_ledger LEFT JOIN spend_context ON role = note_key AND run_id = window_end_ns ORDER BY run`).all();
  assert.deepEqual(charges.map((row) => ({ ...row })), ["title-run-1", "title-run-2"].map((run) => (
    { note_key: "job:task-title", run, cost_usd: 0.01, job: "task-title", task_id: "task-1" }
  )));
});

test("runJobStructured reports the pair on both the ok and the failed branch", async () => {
  setLlmConfig({ runners: { "task-title": "codex" } });

  reply = '{"title":"named"}';
  const ok = await runJobStructured<typeof TitleSchema>(
    "task-title",
    "prompt",
    (raw) => TitleSchema.safeParse(JSON.parse(raw)).data ?? null,
    "Title",
  );
  assert.equal(ok.kind, "ok");
  assert.deepEqual(ok.execution, { runner: "codex", model: "gpt-6-luna" });

  spawned = [];
  reply = "not json at all";
  const failed = await runJobStructured<typeof TitleSchema>(
    "task-title",
    "prompt",
    () => null,
    "Title",
  );
  assert.equal(failed.kind, "failed");
  // A caller recording what it TRIED needs the pair exactly as much as one recording what
  // worked - and both attempts of the retry ran on it, which is what makes it one answer.
  assert.deepEqual(failed.execution, { runner: "codex", model: "gpt-6-luna" });
  assert.deepEqual(
    spawned.map((s) => s.runner),
    ["codex", "codex"],
    "the parse retry must not land on a different provider than the first attempt",
  );
});

test("onExecution fires before the first attempt, so an in-flight row can be labelled", async () => {
  // The `llm_calls` row is inserted from inside `observer.start` and closed at `finish`, which
  // is earlier than any return value. Without this hook the engine had no way to name the pair
  // except by resolving it again, which is the bug.
  setLlmConfig({ runners: { "workflow-context": "codex" } });
  reply = '{"constraints":[],"acceptanceCriteria":[]}';
  const order: string[] = [];

  await runJobStructured<typeof TitleSchema>(
    "workflow-context",
    "prompt",
    (raw) => TitleSchema.safeParse(JSON.parse(raw)).data ?? null,
    "Compaction",
    {
      onExecution: (execution) => order.push(`execution:${execution.runner}`),
      observer: { start: (attempt) => void order.push(`start:${attempt}`), finish: () => {} },
    },
  );

  assert.deepEqual(order.slice(0, 2), ["execution:codex", "start:1"]);
});

const RAW: RawWorkflowContext = {
  primaryGoal: { rawPrompt: "ship it", refined: "Ship it", sourceNoteKey: "n1" },
  humanDecisions: [],
  priorPersonaFeedback: [],
  session: { agent: "claude", name: "work", cwd: "/repo", branch: "feature" },
  evidence: {
    headSha: "abc",
    diffFingerprint: "diff",
    diff: "patch",
    diffTruncated: false,
    workingTreeDirty: false,
    workingTreeStatus: [],
    workingTreeStatusTruncated: false,
    transcript: [],
    transcriptAnchor: 12,
    transcriptTruncated: false,
    standards: [],
    standardsTruncated: false,
  },
};

test("the compaction stamp records the provider the call used, not the app-wide one", async () => {
  // Asserted with a per-job override SET, because that is the case where a re-resolving label
  // and the real call diverge every time rather than only under a race. With no override the
  // two coincide and the assertion proves nothing.
  setLlmConfig({ runner: "claude", runners: { "workflow-context": "codex" } });
  reply = '{"constraints":["be quick"],"acceptanceCriteria":["it works"],"canonicalCriteria":[]}';

  const snapshot = await compactWorkflowContext(RAW);

  assert.equal(snapshot.compaction.status, "model");
  assert.deepEqual(timeouts, [150_000]);
  assert.deepEqual(spawned, [{ runner: "codex", model: "gpt-6-luna" }]);
  assert.equal(snapshot.compaction.runner, "codex", "the stamp named the app-wide provider");
  assert.equal(snapshot.compaction.model, "gpt-6-luna");
});

test("a failed compaction stamps the provider it tried, on the same evidence", async () => {
  setLlmConfig({ runners: { "workflow-context": "codex" } });
  reply = "not json";

  const snapshot = await compactWorkflowContext(RAW);

  assert.equal(snapshot.compaction.status, "fallback");
  assert.deepEqual(timeouts, [150_000, 150_000]);
  assert.equal(snapshot.compaction.runner, "codex");
  assert.equal(snapshot.compaction.model, "gpt-6-luna");
});

for (const scenario of ["parse", "transport", "corrected", "cancelled"] as const) {
  test(`mapping ${scenario} counts actual Codex executions across the structured job boundary`, async () => {
    const { fallbackWorkflowContext, reconcileWorkflowCoverage } = await import("../src/server/workflows/context.ts");
    setLlmConfig({ runners: { "workflow-context": "codex" } });
    assert.equal(LLM_RUNNERS.codex.structuredOutput, null);
    let calls = 0;
    let active = true;
    LLM_RUNNERS.codex.run = async (_prompt, opts) => {
      calls++;
      timeouts.push(opts?.timeoutMs);
      if (scenario === "transport") throw new Error("provider unavailable");
      if (scenario === "cancelled") active = false;
      return scenario === "corrected" && calls === 2 ? '{"criterionMappings":[]}' : "invalid JSON";
    };
    const starts: number[] = [];
    const finishes: number[] = [];
    const result = await reconcileWorkflowCoverage({
      ...fallbackWorkflowContext(RAW, null),
      canonicalCriteria: [{ id: "canonical", text: "Expected behavior", material: true, suggestedProofClass: null }],
      criterionMappings: [],
    }, [{ clientCriterionId: "claim", criterion: "Paraphrased behavior", proofClass: "focused_execution",
      repositoryScope: "repo-01", links: [] }], {
      active: () => active,
      reconciliationObserver: { start: (attempt) => { starts.push(attempt); }, finish: (attempt) => { finishes.push(attempt); } },
    });
    assert.equal(calls, scenario === "cancelled" ? 1 : 2);
    assert.deepEqual(timeouts, scenario === "cancelled" ? [150_000] : [150_000, 150_000]);
    assert.deepEqual(starts, scenario === "cancelled" ? [1] : [1, 2]);
    assert.deepEqual(finishes, starts);
    assert.equal(result.reconciliation?.attempts, calls);
    assert.equal(result.reconciliation?.status, scenario === "corrected" ? "complete" : "failed");
    assert.equal(result.reconciliation?.cause, scenario === "corrected" ? null : scenario);
    if (scenario !== "cancelled") {
      await reconcileWorkflowCoverage(result, [{ clientCriterionId: "claim", criterion: "Paraphrased behavior",
        proofClass: "focused_execution", repositoryScope: "repo-01", links: [] }], { previous: result });
      assert.equal(calls, 2, "a restart must reuse the completed result or exhausted budget");
    }
  });
}
