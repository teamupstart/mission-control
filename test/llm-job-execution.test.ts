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
const { LLM_JOB_SPECS } = await import("../src/shared/llm-jobs.ts");
const { LLM_RUNNER_IDS } = await import("../src/shared/llm.ts");
const { assessWorkflowPullRequestDraft, compactWorkflowContext, fallbackWorkflowContext } = await import("../src/server/workflows/context.ts");
import type { ThinkingLevel } from "../src/shared/types.ts";
import type { LlmRunnerId } from "../src/shared/llm.ts";
import type { PullRequestDraftPreflightFailure, RawWorkflowContext } from "../src/server/workflows/context.ts";
import { tempDir } from "./temp-root.mjs";


/** What each runner was actually asked to spawn, in call order. */
let spawned: { runner: LlmRunnerId; model: string | undefined }[] = [];
let timeouts: (number | undefined)[] = [];
let efforts: (ThinkingLevel | undefined)[] = [];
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
  reply = "";
  // Stubbed per runner rather than through one shared fake, because the whole question here
  // is WHICH runner was reached, and a single fake standing in for both cannot answer it.
  for (const id of LLM_RUNNER_IDS) {
    LLM_RUNNERS[id].run = async (_prompt, opts) => {
      spawned.push({ runner: id, model: opts?.model });
      timeouts.push(opts?.timeoutMs);
      efforts.push(opts?.effort);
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

const TitleSchema = z.object({ title: z.string() });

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

const PREFLIGHT_DRAFT = {
  repoSlot: "repo-01",
  repoRoot: "/repo",
  checkout: "/repo",
  writing: { version: 1 as const, source: "shipped" as const, digest: "a".repeat(64), markdown: "PR rules" },
  candidate: { title: "fix(workflows): name the Preflight failure", body: "## Summary\n\nNames the failure." },
};

/**
 * One scenario per branch of Preflight's retry predicate. `retried` is whether the one transient
 * retry ran: only a plain transport failure and a provider's `retryable` refusal (a 429 or a
 * capacity notice, the leading hypothesis for the live 0-byte failures) get it.
 */
const PREFLIGHT_FAILURES = [
  { scenario: "a plain transport", providerFailure: undefined, retried: true },
  { scenario: "a retryable-provider", providerFailure: "retryable", retried: true },
  { scenario: "an exhausted-usage", providerFailure: "token_exhausted", retried: false },
  { scenario: "a sign-in-required", providerFailure: "authentication", retried: false },
  { scenario: "a turn-limit", providerFailure: "turn_limit", retried: false },
] as const;

async function preflightOnCodex(
  run: (call: number) => string,
  opts: {
    active?: (attempt: number) => boolean;
    auditAttribution?: NonNullable<Parameters<typeof assessWorkflowPullRequestDraft>[3]>["auditAttribution"];
  } = {},
) {
  // Codex stands in for headless Gemini here: neither guarantees the reply's shape.
  setLlmConfig({ runners: { "workflow-context": "codex" } });
  assert.equal(LLM_RUNNERS.codex.structuredOutput, null);
  let calls = 0;
  LLM_RUNNERS.codex.run = async () => run(++calls);
  const starts: number[] = [];
  const finishes: { attempt: number; error: string | null; providerFailure?: string }[] = [];
  const outcome = await assessWorkflowPullRequestDraft(fallbackWorkflowContext(RAW, null), PREFLIGHT_DRAFT, [], {
    observer: {
      start: (attempt) => {
        starts.push(attempt);
        return opts.active ? opts.active(attempt) : undefined;
      },
      finish: (attempt, outcome) => {
        finishes.push({ attempt, error: outcome.error, ...(outcome.providerFailure ? { providerFailure: outcome.providerFailure } : {}) });
      },
    },
    transientRetryDelayMs: 0,
    ...(opts.auditAttribution ? { auditAttribution: opts.auditAttribution } : {}),
  });
  // The result carries the assessment or its failure, never both and never neither.
  const assessment = outcome.ok ? outcome.assessment : null;
  const failures: PullRequestDraftPreflightFailure[] = outcome.ok ? [] : [outcome.failure];
  return { assessment, calls: () => calls, starts, finishes, failures };
}

const PASS_REPLY = '{"verdict":"pass","summary":"The draft follows the writing instructions."}';

for (const { scenario, providerFailure, retried } of PREFLIGHT_FAILURES) {
  test(`Preflight: ${scenario} failure is ${retried ? "retried once" : "reported without a retry"}`, async () => {
    const { ProviderFailure } = await import("../src/server/llm/provider-failure.ts");
    const failure = () => providerFailure
      ? new ProviderFailure(`agy: ${scenario}`, null, providerFailure)
      : new Error("gemini returned an empty response");
    // Fails first; a retry, if one runs, succeeds.
    const result = await preflightOnCodex((call) => {
      if (call === 1) throw failure();
      return PASS_REPLY;
    });
    assert.equal(result.finishes[0]?.providerFailure, providerFailure);
    if (retried) {
      assert.equal(result.calls(), 2, "one transient failure is retried once");
      assert.deepEqual(result.starts, [1, 2], "each execution keeps its own ledger attempt number");
      assert.equal(result.finishes[1]?.error, null);
      assert.equal(result.assessment?.verdict, "pass");
      assert.deepEqual(result.failures, []);
      return;
    }
    assert.equal(result.calls(), 1, `${scenario} will not clear in seconds, so it is not retried`);
    assert.deepEqual(result.starts, [1]);
    assert.equal(result.assessment, null);
    assert.equal(result.failures.length, 1);
    assert.deepEqual({ ...result.failures[0], reason: "" }, { stage: "assessment", cause: "transport", providerFailure, reason: "" });
    assert.match(result.failures[0]!.reason, new RegExp(`^Workflow pull request draft Preflight failed: ProviderFailure: agy: ${scenario}$`));
  });
}

test("Preflight: a retryable failure that recurs is reported once, after exactly two executions", async () => {
  const { ProviderFailure } = await import("../src/server/llm/provider-failure.ts");
  const result = await preflightOnCodex(() => { throw new ProviderFailure("agy: RESOURCE_EXHAUSTED", null, "retryable"); });
  assert.equal(result.calls(), 2, "the retry is bounded to one");
  assert.deepEqual(result.starts, [1, 2]);
  assert.equal(result.assessment, null);
  assert.deepEqual(result.failures, [{
    stage: "assessment", cause: "transport", providerFailure: "retryable",
    reason: "Workflow pull request draft Preflight failed: ProviderFailure: agy: RESOURCE_EXHAUSTED",
  }]);
});

test("Preflight: a capture that stops is never retried", async () => {
  // The first attempt fails transiently; by the retry the capture is no longer active, so the
  // retry's own start refuses and no second execution reaches the provider.
  const result = await preflightOnCodex(() => { throw new Error("agy exited 1 before it answered"); }, {
    active: (attempt) => attempt === 1,
  });
  assert.equal(result.calls(), 1);
  assert.deepEqual(result.starts, [1, 2]);
  assert.deepEqual(result.failures.map((f) => [f.stage, f.cause]), [["assessment", "cancelled"]]);

  // Stopped before the first attempt: nothing runs and nothing is retried.
  const stopped = await preflightOnCodex(() => PASS_REPLY, { active: () => false });
  assert.equal(stopped.calls(), 0);
  assert.deepEqual(stopped.starts, [1]);
  assert.deepEqual(stopped.failures.map((f) => [f.stage, f.cause]), [["assessment", "cancelled"]]);
});

test("Preflight: a parse failure is reported without a transient retry", async () => {
  const result = await preflightOnCodex(() => '{"outcome":"looks fine"}');
  // The shape is not guaranteed, so the corrected parse retry still runs once; no transient retry follows.
  assert.equal(result.calls(), 2);
  assert.equal(result.failures.length, 1);
  assert.deepEqual({ ...result.failures[0], reason: "" }, { stage: "assessment", cause: "parse", providerFailure: undefined, reason: "" });
  assert.match(result.failures[0]!.reason, /did not match the required shape/);
});

const NEEDS_CHANGES_REPLY = JSON.stringify({
  verdict: "needs_changes",
  summary: "Add a Customer impact heading.",
  findings: [{ title: "Missing heading", detail: "No Customer impact heading.", requiredAction: "Add the heading.", claimsOperatorRejection: false }],
});
const AUDIT_OK = {
  summaryClaimsOperatorRejection: false, summarySupportedByDecisionIndex: null, summaryIndependentRequirements: [],
  findings: [{ findingIndex: 0, claimsOperatorRejection: false, supportedByDecisionIndex: null, rationale: "No rejection claimed." }],
};

test("Preflight's attribution audit retries one transient failure and reports a lasting one as the audit's", async () => {
  let auditCalls = 0;
  const recovered = await preflightOnCodex(() => NEEDS_CHANGES_REPLY, {
    auditAttribution: async () => {
      auditCalls++;
      return auditCalls === 1
        ? { kind: "failed", cause: "transport", reason: "audit: agy exited 1", providerFailure: "retryable" }
        : { kind: "ok", value: AUDIT_OK };
    },
  });
  assert.equal(auditCalls, 2, "a transient audit failure is retried once");
  assert.equal(recovered.assessment?.verdict, "needs_changes");
  assert.deepEqual(recovered.failures, []);

  auditCalls = 0;
  const exhausted = await preflightOnCodex(() => NEEDS_CHANGES_REPLY, {
    auditAttribution: async () => {
      auditCalls++;
      return { kind: "failed", cause: "transport", reason: "audit: quota reached", providerFailure: "token_exhausted" };
    },
  });
  assert.equal(auditCalls, 1, "exhausted usage is not retried");
  assert.equal(exhausted.assessment, null);
  assert.deepEqual(exhausted.failures, [{
    stage: "attribution_audit", cause: "transport", providerFailure: "token_exhausted", reason: "audit: quota reached",
  }]);

  auditCalls = 0;
  const thrown = await preflightOnCodex(() => NEEDS_CHANGES_REPLY, {
    auditAttribution: async () => { auditCalls++; throw new Error("audit runner crashed"); },
  });
  assert.equal(auditCalls, 2, "an injected audit that throws is a transport failure, retried once");
  assert.deepEqual(thrown.failures, [{ stage: "attribution_audit", cause: "transport", providerFailure: undefined, reason: "audit runner crashed" }]);

  const incomplete = await preflightOnCodex(() => NEEDS_CHANGES_REPLY, {
    auditAttribution: async () => ({ kind: "ok", value: { ...AUDIT_OK, findings: [] } }),
  });
  assert.deepEqual(incomplete.failures, [{ stage: "attribution_audit", cause: "parse", reason: "The attribution audit covered 0 of 1 findings." }]);
});

test("the capture error names the provider, the model and the runner's own error", async () => {
  const { PullRequestDraftPreflightUnavailable } = await import("../src/server/workflows/pull-request-writing.ts");
  assert.equal(new PullRequestDraftPreflightUnavailable().message,
    "Pull request draft Preflight could not verify the reviewed content. Retry the review.");
  assert.equal(
    new PullRequestDraftPreflightUnavailable("the assessment on gemini gemini-4-hydrogen-high failed: Workflow pull request draft Preflight failed: Error: gemini returned an empty response").message,
    "Pull request draft Preflight could not verify the reviewed content: the assessment on gemini gemini-4-hydrogen-high failed: Workflow pull request draft Preflight failed: Error: gemini returned an empty response. Retry the review.",
  );
  assert.equal(PullRequestDraftPreflightUnavailable.code, "pull_request_draft_preflight_unavailable", "the retry path still recognizes the code");
});
