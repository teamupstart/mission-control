import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type {
  GeminiWorkloadUsage,
  PersonaWorkloadRequest,
  RepositoryReviewProvider,
  RepositoryViewDescriptor,
  WorkloadProvider,
} from "../src/shared/repository-access.ts";
import { DEFAULT_WORKFLOW_POLICY } from "../src/shared/workflow.ts";
import { settleRepositoryArtifacts } from "./helpers/repository-artifacts.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-gemini-local-inspector-p2-");
process.env.MISSION_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const {
  clearGeminiAuthState,
  formatLocalReviewCapabilityDiagnostic,
  geminiSdkCredentialDigest,
  getInspectorConfig,
  localInspectorCapabilityDiagnostic,
  localInspectorGeminiAuthDiagnostic,
  localInspectorQuotaDiagnostic,
  personaRepositoryProviderRefusal,
  recordGeminiAuthFailure,
  recordGeminiAuthVerified,
  resolveLocalInspectorCapability,
  setInspectorConfig,
} = await import("../src/server/inspector/config.ts");
const { getLlmConfig, setLlmConfig } = await import("../src/server/llm/config.ts");
const { AgyVersionError } = await import("../src/server/agy/version.ts");
const {
  AGY_NOT_INSTALLED_REMEDY,
  AGY_QUOTA_REMEDY,
  AGY_SIGNED_OUT_REMEDY,
  AGY_TOO_OLD_REMEDY,
  GEMINI_INTERACTIVE_PROMPT_REMEDY,
  GEMINI_UNSUPPORTED_ACCOUNT_REMEDY,
} = await import("../src/server/harness/gemini/auth-diagnosis.ts");
const { GEMINI_SDK_NO_CREDENTIAL } = await import("../src/server/llm/gemini-sdk.ts");
const { setLlmSpendSink } = await import("../src/server/llm/spend.ts");
const { recordSpendReport } = await import("../src/server/spend-ledger.ts");
const { ProviderFailure } = await import("../src/server/llm/provider-failure.ts");
const { reportInspectorSpend } = await import("../src/server/workflows/repository-review.ts");
const {
  GEMINI_LOCAL_INSPECTOR_READY,
  isGeminiLocalInspectorActive,
  REPOSITORY_PROVIDERS,
  RepositoryCapabilityError,
  repositoryProviderError,
  repositoryWorkerResult,
} = await import("../src/server/workflows/persona-workload/providers.ts");
const { runGeminiSdkRepositoryWorkload } = await import("../src/server/workflows/persona-workload/gemini-sdk-provider.ts");
const { runGeminiAgyRepositoryWorkload } = await import("../src/server/workflows/persona-workload/gemini-agy-provider.ts");
const { LocalPersonaWorkloadExecutor } = await import("../src/server/workflows/persona-workload/executor.ts");
const {
  INSPECTOR_REPOSITORY_PROVIDERS,
  isRepositoryReviewProvider,
  PERSONA_REPOSITORY_PROVIDERS,
  PersonaWorkloadRequestSchema,
  PersonaWorkloadResultSchema,
  REPOSITORY_CAPABILITY_REASONS,
  REPOSITORY_DEFAULT_BUDGETS,
  REPOSITORY_HISTORY_POLICY_V1,
  REPOSITORY_OPERATION_IDS,
  WORKLOAD_PROVIDERS,
} = await import("../src/shared/repository-access.ts");
const { defaultWindowForModel, parseContextWindowSize } = await import("../src/shared/model.ts");
const { GEMINI_PRICE_VERSION } = await import("../src/shared/gemini-pricing.ts");
const { InspectorConfigPatchSchema, LlmConfigPatchSchema } = await import("../src/shared/protocol.ts");

const priorInspector = InspectorConfigPatchSchema.parse(getInspectorConfig());
const priorLlm = LlmConfigPatchSchema.parse(getLlmConfig());
const restoreSpendSink = setLlmSpendSink((report) => {
  recordSpendReport(report);
});

beforeEach(() => {
  clearGeminiAuthState();
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: true });
});

after(async () => {
  clearGeminiAuthState();
  setLlmSpendSink(restoreSpendSink);
  setInspectorConfig(priorInspector);
  setLlmConfig(priorLlm);
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-recovery", enabled: false });
  await settleRepositoryArtifacts();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function baseInspectorRequest(overrides: Partial<PersonaWorkloadRequest> = {}): PersonaWorkloadRequest {
  return PersonaWorkloadRequestSchema.parse({
    version: 1,
    workloadId: "workload-gemini-1",
    attemptId: "attempt-gemini-1",
    submissionId: "submission-gemini-1",
    idempotencyKey: "idem-gemini-1",
    accounting: {
      callId: "call-gemini-1",
      runId: "run-gemini-1",
      purpose: "inspector_review",
      attempt: 1,
    },
    execution: {
      provider: "gemini",
      model: "gemini-2.5-pro",
      transport: "sdk",
    },
    prompt: "Inspect the repository diff.",
    images: [],
    artifact: { locator: "artifact", digest: "a".repeat(64) },
    policy: { version: 1, operations: REPOSITORY_OPERATION_IDS },
    budgets: REPOSITORY_DEFAULT_BUDGETS,
    deadline: Date.now() + 30_000,
    cancellationGeneration: 1,
    requiredCapability: "repository_evidence_v1",
    ...overrides,
  });
}

const emptyView: RepositoryViewDescriptor = {
  version: 1,
  snapshotDigest: "a".repeat(64),
  policyVersion: 1,
  objectView: "fixture",
  head: null,
  base: null,
  indexTree: "0".repeat(40),
  worktreeTree: "0".repeat(40),
  historyPolicy: REPOSITORY_HISTORY_POLICY_V1,
  retainedRevisions: [],
  frontier: [],
  retainedCommitCount: 0,
  retainedBlobBytes: 0,
  worktree: [],
  index: [],
};

test("isRepositoryReviewProvider defaults fail-closed to persona_review and allows gemini only for inspector_review", () => {
  assert.deepEqual(WORKLOAD_PROVIDERS, ["claude", "codex", "gemini"]);
  assert.deepEqual(INSPECTOR_REPOSITORY_PROVIDERS, ["claude", "codex", "gemini"]);
  assert.deepEqual(PERSONA_REPOSITORY_PROVIDERS, ["claude", "codex"]);

  assert.equal(isRepositoryReviewProvider("claude"), true);
  assert.equal(isRepositoryReviewProvider("codex"), true);
  assert.equal(isRepositoryReviewProvider("gemini"), false);
  assert.equal(isRepositoryReviewProvider("gemini", "persona_review"), false);
  assert.equal(isRepositoryReviewProvider("claude", "persona_review"), true);
  assert.equal(isRepositoryReviewProvider("codex", "persona_review"), true);
  assert.equal(isRepositoryReviewProvider("gemini", "inspector_review"), true);
  assert.equal(isRepositoryReviewProvider("claude", "inspector_review"), true);
  assert.equal(isRepositoryReviewProvider("codex", "inspector_review"), true);
  assert.equal(isRepositoryReviewProvider("pi", "inspector_review"), false);

  // Compile-time narrowing check: persona_review narrows WorkloadProvider to RepositoryReviewProvider
  // in the true branch and retains "gemini" (never `never`) in the false branch.
  const candidate: WorkloadProvider = "gemini";
  if (isRepositoryReviewProvider(candidate, "persona_review")) {
    const narrowed: RepositoryReviewProvider = candidate;
    assert.fail(`unexpected persona provider ${narrowed}`);
  } else {
    const excluded: "gemini" = candidate;
    assert.equal(excluded, "gemini");
  }
});

test("PersonaWorkloadRequestSchema enforces transport and purpose constraints for Gemini vs Claude/Codex", () => {
  for (const transport of ["sdk", "headless"] as const) {
    const valid = baseInspectorRequest({
      execution: { provider: "gemini", model: "gemini-2.5-pro", transport },
    });
    assert.equal(valid.execution.provider, "gemini");
    assert.equal(valid.execution.transport, transport);
  }

  // Gemini without transport is refused.
  assert.equal(PersonaWorkloadRequestSchema.safeParse({
    ...baseInspectorRequest(),
    execution: { provider: "gemini", model: "gemini-2.5-pro" },
  }).success, false);

  // Gemini for persona_review is refused even with a valid transport and persona snapshot.
  assert.equal(PersonaWorkloadRequestSchema.safeParse({
    ...baseInspectorRequest(),
    accounting: { callId: "c1", runId: "r1", purpose: "persona_review", attempt: 1 },
    persona: {
      sourcePersonaId: "reviewer",
      sourceRevision: 1,
      name: "Reviewer",
      description: "",
      guidanceMarkdown: "Review",
      runner: "gemini",
      model: "gemini-2.5-pro",
    },
  }).success, false);

  // Claude and Codex accept omitted transport and reject an explicit transport.
  for (const provider of ["claude", "codex"] as const) {
    assert.equal(PersonaWorkloadRequestSchema.safeParse({
      ...baseInspectorRequest(),
      execution: { provider, model: provider === "claude" ? "claude-opus-5-5" : "gpt-6.2-sol" },
    }).success, true);
    assert.equal(PersonaWorkloadRequestSchema.safeParse({
      ...baseInspectorRequest(),
      execution: { provider, model: provider === "claude" ? "claude-opus-5-5" : "gpt-6.2-sol", transport: "sdk" },
    }).success, false);
  }
});

test("RepositoryCapabilityReason is append-only and PersonaWorkloadResultSchema carries actualModel and billing on both arms", () => {
  assert.deepEqual(REPOSITORY_CAPABILITY_REASONS, [
    "unverified_build",
    "tool_inventory",
    "unsupported_effort",
    "unsupported_provider",
    "unsupported_transport",
    "missing_binary",
    "unsupported_purpose",
  ]);

  const completed = PersonaWorkloadResultSchema.parse({
    status: "completed",
    providerRunId: "run-1",
    actualModel: "gemini-4-neon",
    billing: "quota-only",
    result: { kind: "inspector_verdict", verdict: { summary: "Clean", findings: [], resolved: [] } },
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      reasoning_output_tokens: 10,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 0,
    },
  });
  assert.equal(completed.status, "completed");
  assert.equal(completed.actualModel, "gemini-4-neon");
  assert.equal(completed.billing, "quota-only");

  const failed = PersonaWorkloadResultSchema.parse({
    status: "failed",
    code: "provider_unavailable",
    providerFailure: "token_exhausted",
    actualModel: "gemini-2.5-pro",
    billing: "api",
    usage: { input_tokens: 50, output_tokens: 10 },
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.actualModel, "gemini-2.5-pro");
  assert.equal(failed.billing, "api");

  // Invalid billing and overlong actualModel are rejected.
  assert.equal(PersonaWorkloadResultSchema.safeParse({
    status: "failed",
    code: "provider_unavailable",
    billing: "free",
  }).success, false);
  assert.equal(PersonaWorkloadResultSchema.safeParse({
    status: "failed",
    code: "provider_unavailable",
    actualModel: "x".repeat(201),
  }).success, false);
});

test("defaultWindowForModel recognizes gemini-pro-orchestrator-* as 1,048,576 long-context", () => {
  assert.equal(defaultWindowForModel("gemini-pro-orchestrator-neon"), 1_048_576);
  assert.equal(defaultWindowForModel("gemini-pro-orchestrator-carbon"), 1_048_576);
  assert.equal(defaultWindowForModel("gemini-pro-orchestrator"), 1_048_576);
  assert.deepEqual(parseContextWindowSize("gemini-pro-orchestrator-neon"), {
    size: 1_048_576,
    longContext: true,
  });
});

test("ProviderFailure telemetry propagates through repositoryProviderError, worker result, and LocalPersonaWorkloadExecutor", async () => {
  const canonicalUsage: GeminiWorkloadUsage = {
    input_tokens: 1_200,
    output_tokens: 450,
    reasoning_output_tokens: 150,
    cache_read_input_tokens: 300,
    cache_creation_input_tokens: 40,
  };
  const failure = new ProviderFailure(
    "Individual quota reached",
    "usage_limit_reached",
    "token_exhausted",
    Date.now() + 60_000,
    { usage: { ...canonicalUsage }, actualModel: "gemini-4-neon", billing: "quota-only" },
  );
  const encoded = repositoryProviderError(failure);
  assert.equal(encoded.status, "failed");
  assert.equal(encoded.providerFailure, "token_exhausted");
  assert.deepEqual(encoded.usage, canonicalUsage);
  assert.equal(encoded.actualModel, "gemini-4-neon");
  assert.equal(encoded.billing, "quota-only");

  // Worker result preserves actualModel and billing on both completed and invalid_verdict replies.
  const req = baseInspectorRequest();
  const completed = repositoryWorkerResult(req, {
    verdict: { summary: "Ok", findings: [], resolved: [] },
    usage: canonicalUsage,
    providerRunId: "g-1",
    actualModel: "gemini-4-neon",
    billing: "api",
  });
  assert.equal(completed.status, "completed");
  assert.equal(completed.actualModel, "gemini-4-neon");
  assert.equal(completed.billing, "api");

  const invalid = repositoryWorkerResult(req, {
    verdict: undefined,
    usage: canonicalUsage,
    providerRunId: "g-2",
    actualModel: "gemini-4-neon",
    billing: "unknown",
  });
  assert.equal(invalid.status, "failed");
  assert.equal(invalid.code, "invalid_verdict");
  assert.equal(invalid.actualModel, "gemini-4-neon");
  assert.equal(invalid.billing, "unknown");

  // LocalPersonaWorkloadExecutor forwards telemetry from thrown ProviderFailure onto terminal failed event.
  const exec = new LocalPersonaWorkloadExecutor({
    materializer: {
      materialize: async (identity) => ({
        identity,
        descriptor: emptyView,
        objectDirectory: "/fixture",
        release: async () => {},
      }),
    },
    repositoryMcpBundle: "/fixture/server.mjs",
    nodeBinary: process.execPath,
    gitBinary: "/usr/bin/git",
    providerBinary: async () => "/fixture/agy",
    providerEnvironment: async () => ({}),
    providers: {
      gemini: async () => {
        throw failure;
      },
    },
  });
  const events = [];
  for await (const event of exec.dispatch(req, new AbortController().signal)) {
    events.push(event);
  }
  const terminal = events.at(-1)!;
  assert.equal(terminal.type, "terminal");
  if (terminal.type === "terminal") {
    assert.equal(terminal.result.status, "failed");
    assert.deepEqual(terminal.result.usage, canonicalUsage);
    assert.equal(terminal.result.actualModel, "gemini-4-neon");
    assert.equal(terminal.result.billing, "quota-only");
  }

  // Regression: failed-provider telemetry survives teardown/workspace cleanup failures (`artifact_unavailable`).
  let createdRoot: string | undefined;
  let lockedDir: string | undefined;
  const failingCleanupExec = new LocalPersonaWorkloadExecutor({
    materializer: {
      materialize: async (identity) => ({
        identity,
        descriptor: emptyView,
        objectDirectory: "/fixture",
        release: async () => {
          throw new Error("lease release failed");
        },
      }),
    },
    repositoryMcpBundle: "/fixture/server.mjs",
    nodeBinary: process.execPath,
    gitBinary: "/usr/bin/git",
    providerBinary: async () => "/fixture/agy",
    providerEnvironment: async () => ({}),
    providers: {
      gemini: async (launch) => {
        createdRoot = dirname(launch.cwd);
        lockedDir = join(launch.cwd, "locked");
        writeFileSync(join(launch.cwd, "marker.txt"), "x");
        chmodSync(launch.cwd, 0o500);
        throw failure;
      },
    },
  });
  const cleanupEvents = [];
  try {
    for await (const event of failingCleanupExec.dispatch(
      baseInspectorRequest({ workloadId: "workload-gemini-cleanup-fail" }),
      new AbortController().signal,
    )) {
      cleanupEvents.push(event);
    }
  } finally {
    if (lockedDir) {
      try { chmodSync(dirname(lockedDir), 0o700); } catch { /* ignore */ }
    }
    if (createdRoot) {
      try { chmodSync(createdRoot, 0o700); } catch { /* ignore */ }
      rmSync(createdRoot, { recursive: true, force: true });
    }
  }
  const cleanupTerminal = cleanupEvents.at(-1)!;
  assert.equal(cleanupTerminal.type, "terminal");
  if (cleanupTerminal.type === "terminal") {
    assert.equal(cleanupTerminal.result.status, "failed");
    assert.equal(cleanupTerminal.result.code, "artifact_unavailable");
    assert.deepEqual(cleanupTerminal.result.usage, canonicalUsage);
    assert.equal(cleanupTerminal.result.actualModel, "gemini-4-neon");
    assert.equal(cleanupTerminal.result.billing, "quota-only");
  }
});

test("reportInspectorSpend maps canonical 5-field GeminiWorkloadUsage and applies fail-closed D8 billing across completed and failed runs", () => {
  const usage: GeminiWorkloadUsage = {
    input_tokens: 10_000,
    output_tokens: 2_000,
    reasoning_output_tokens: 500,
    cache_read_input_tokens: 4_000,
    cache_creation_input_tokens: 250,
  };
  const execution = { provider: "gemini" as const, model: "gemini-2.5-pro", transport: "headless" as const };
  const queryRow = (runId: string) =>
    openDb()
      .prepare(
        `SELECT agent, model_id, input, output, reasoning_output,
                cache_read, cache_write, cost_usd, cost_known, cost_basis, pricing_version
         FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
      )
      .get(runId) as Record<string, unknown> | undefined;

  // 1. Confirmed metered API run (completed) -> priced at Standard API rates, using actualModel.
  const apiId = `gem-api-${randomUUID()}`;
  reportInspectorSpend(execution, {
    status: "completed",
    providerRunId: apiId,
    actualModel: "gemini-2.5-pro",
    billing: "api",
    result: { kind: "inspector_verdict", verdict: { summary: "Ok", findings: [], resolved: [] } },
    usage: { ...usage },
  });
  const apiRow = queryRow(apiId);
  assert.ok(apiRow);
  assert.equal(apiRow.agent, "gemini");
  assert.equal(apiRow.model_id, "gemini-2.5-pro");
  assert.equal(apiRow.input, 10_000);
  assert.equal(apiRow.output, 2_000);
  assert.equal(apiRow.reasoning_output, 500);
  assert.equal(apiRow.cache_read, 4_000);
  assert.equal(apiRow.cache_write, 250);
  assert.equal(apiRow.cost_known, 1);
  assert.equal(apiRow.cost_basis, "api-equivalent");
  assert.equal(apiRow.pricing_version, GEMINI_PRICE_VERSION);
  assert.ok(Number(apiRow.cost_usd) > 0);

  // 2. Failed multi-turn API run (with fallbackRunId when providerRunId absent) -> still recorded and priced.
  const failedApiId = `gem-failed-api-${randomUUID()}`;
  reportInspectorSpend(
    { provider: "gemini", model: "gemini-3.1-pro-preview", transport: "sdk" },
    {
      status: "failed",
      code: "provider_unavailable",
      providerFailure: "token_exhausted",
      actualModel: "gemini-2.5-pro",
      billing: "api",
      usage: { ...usage },
    },
    failedApiId,
  );
  const failedApiRow = queryRow(failedApiId);
  assert.ok(failedApiRow);
  assert.equal(failedApiRow.model_id, "gemini-2.5-pro");
  assert.equal(failedApiRow.input, 10_000);
  assert.equal(failedApiRow.reasoning_output, 500);
  assert.equal(failedApiRow.cost_known, 1);
  assert.equal(failedApiRow.cost_basis, "api-equivalent");

  // 3. All three non-"api" billing states fail closed to unpriced USD while recording full tokens.
  for (const billing of ["quota-only", "unknown", undefined] as const) {
    const id = `gem-${billing ?? "omitted"}-${randomUUID()}`;
    reportInspectorSpend(execution, {
      status: "completed",
      providerRunId: id,
      actualModel: "gemini-4-neon",
      ...(billing ? { billing } : {}),
      result: { kind: "inspector_verdict", verdict: { summary: "Ok", findings: [], resolved: [] } },
      usage: { ...usage },
    });
    const row = queryRow(id);
    assert.ok(row, `expected row for billing=${String(billing)}`);
    assert.equal(row.model_id, "gemini-4-neon");
    assert.equal(row.input, 10_000);
    assert.equal(row.output, 2_000);
    assert.equal(row.reasoning_output, 500);
    assert.equal(row.cache_read, 4_000);
    assert.equal(row.cache_write, 250);
    assert.equal(row.cost_known, 0, `billing=${String(billing)} must be unpriced`);
    assert.equal(row.cost_basis, "unpriced");
    assert.equal(row.pricing_version, "");
  }
});

test("GEMINI_LOCAL_INSPECTOR_READY starts false and stubbed Gemini provider entrypoints fail closed with unsupported_transport", async () => {
  assert.equal(GEMINI_LOCAL_INSPECTOR_READY, false);
  assert.equal(isGeminiLocalInspectorActive({}), false);
  assert.equal(isGeminiLocalInspectorActive({ MISSION_GEMINI_LOCAL_INSPECTOR_TEST: "1" }), true);

  const launch = {
    request: baseInspectorRequest({ execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" } }),
    binary: "/fake/agy",
    cwd: "/tmp",
    env: {},
    mcp: { command: process.execPath, args: [], env: {} },
    signal: AbortSignal.timeout(5_000),
  };

  await assert.rejects(() => REPOSITORY_PROVIDERS.gemini(launch), (error: unknown) =>
    error instanceof RepositoryCapabilityError && error.reason === "unsupported_transport",
  );
  await assert.rejects(() => REPOSITORY_PROVIDERS.gemini({
    ...launch,
    request: baseInspectorRequest({ execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" } }),
  }), (error: unknown) =>
    error instanceof RepositoryCapabilityError && error.reason === "unsupported_transport",
  );
  // Phase 3 implemented the SDK provider: direct invocation without credentials fails closed with authentication.
  await assert.rejects(() => runGeminiSdkRepositoryWorkload(launch), (error: unknown) =>
    error instanceof ProviderFailure && error.kind === "authentication",
  );
  // Phase 4 implemented the headless provider: direct invocation with an unverified binary fails closed with unverified_build.
  await assert.rejects(() => runGeminiAgyRepositoryWorkload({
    ...launch,
    request: baseInspectorRequest({ execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" } }),
  }), (error: unknown) =>
    error instanceof RepositoryCapabilityError && error.reason === "unverified_build",
  );
});

test("resolveLocalInspectorCapability covers Claude/Codex, flag-off, gated, SDK auth states, and headless model inventory", async () => {
  const mkExecution = (id: "claude" | "codex" | "gemini", modelId: string, unknown: string | null = null) => ({
    runner: { id, source: "config" as const, unknown },
    model: { id: modelId, source: "config" as const, unsupported: null },
    effort: undefined,
  });

  // Claude & Codex -> ready, not_applicable, non-blocking.
  for (const runner of ["claude", "codex"] as const) {
    const cap = await resolveLocalInspectorCapability({ execution: mkExecution(runner, "model-1") });
    assert.deepEqual(cap, {
      status: "ready",
      transport: null,
      authState: "not_applicable",
      blocksExecution: false,
      message: null,
      detail: null,
    });
  }

  // Centralized provider eligibility: an ineligible recognized provider blocks inside resolveLocalInspectorCapability.
  const ineligible = await resolveLocalInspectorCapability({
    execution: {
      runner: { id: "pi" as unknown as "claude", source: "config", unknown: null },
      model: { id: "openai/gpt-6-sol", source: "config", unsupported: null },
      effort: undefined,
    },
  });
  assert.equal(ineligible.status, "unavailable");
  assert.equal(ineligible.blocksExecution, true);
  assert.match(formatLocalReviewCapabilityDiagnostic(ineligible), /cannot run on provider "pi".*Settings > Models/);

  // Flag off with stored Gemini choice -> blocksExecution: true naming Feature flags & Models.
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: false });
  const flagOff = await resolveLocalInspectorCapability({ execution: mkExecution("claude", "claude-opus-5-5", "gemini") });
  assert.equal(flagOff.status, "unavailable");
  assert.equal(flagOff.blocksExecution, true);
  assert.match(flagOff.message ?? "", /Gemini integration preview is switched off/);
  assert.match(flagOff.detail ?? "", /Settings > Feature flags.*Settings > Models/);
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });

  // Gated (active: false) -> blocksExecution: true naming Gemini, transport, and Settings > Models.
  for (const transport of ["headless", "sdk"] as const) {
    const gated = await resolveLocalInspectorCapability({
      execution: mkExecution("gemini", "gemini-2.5-pro"),
      transport,
      active: false,
    });
    assert.equal(gated.status, "unavailable");
    assert.equal(gated.transport, transport);
    assert.equal(gated.authState, "not_applicable");
    assert.equal(gated.blocksExecution, true);
    assert.match(formatLocalReviewCapabilityDiagnostic(gated), /Gemini.*Settings > Models/);
  }

  // SDK: missing creds -> blocksExecution: true.
  const sdkMissing = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-2.5-pro"),
    transport: "sdk",
    active: true,
    env: {},
  });
  assert.equal(sdkMissing.status, "unavailable");
  assert.equal(sdkMissing.authState, "missing");
  assert.equal(sdkMissing.blocksExecution, true);
  assert.equal(sdkMissing.message, GEMINI_SDK_NO_CREDENTIAL);

  // SDK: creds present before any run -> ready, authState: "unverified" (never false-positive verified).
  const sdkEnv = { GEMINI_API_KEY: "test-key-1" };
  const sdkUnverified = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-2.5-pro"),
    transport: "sdk",
    active: true,
    env: sdkEnv,
  });
  assert.equal(sdkUnverified.status, "ready");
  assert.equal(sdkUnverified.authState, "unverified");
  assert.equal(sdkUnverified.blocksExecution, false);

  // SDK: verified after successful run with matching credential digest; invalidated when key changes.
  const digest1 = geminiSdkCredentialDigest({ kind: "api-key", apiKey: "test-key-1" });
  recordGeminiAuthVerified("sdk", digest1);
  const sdkVerified = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-2.5-pro"),
    transport: "sdk",
    active: true,
    env: sdkEnv,
  });
  assert.equal(sdkVerified.status, "ready");
  assert.equal(sdkVerified.authState, "verified");
  assert.equal(sdkVerified.blocksExecution, false);

  const sdkRotated = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-2.5-pro"),
    transport: "sdk",
    active: true,
    env: { GEMINI_API_KEY: "test-key-2" },
  });
  assert.equal(sdkRotated.status, "ready");
  assert.equal(sdkRotated.authState, "unverified");

  // Vertex SDK: changing GOOGLE_APPLICATION_CREDENTIALS (path or contents) with unchanged project/location resets verified -> unverified.
  const credA = join(home, "adc-a.json");
  const credB = join(home, "adc-b.json");
  writeFileSync(credA, JSON.stringify({ type: "authorized_user", client_id: "a" }));
  writeFileSync(credB, JSON.stringify({ type: "authorized_user", client_id: "b" }));
  const vertexEnvA = {
    GOOGLE_GENAI_USE_VERTEXAI: "1",
    GOOGLE_CLOUD_PROJECT: "demo-project",
    GOOGLE_CLOUD_LOCATION: "us-central1",
    GOOGLE_APPLICATION_CREDENTIALS: credA,
  };
  const vertexDigestA = geminiSdkCredentialDigest(
    { kind: "vertex", project: "demo-project", location: "us-central1" },
    vertexEnvA,
  );
  recordGeminiAuthVerified("sdk", vertexDigestA);
  const vertexVerified = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-2.5-pro"),
    transport: "sdk",
    active: true,
    env: vertexEnvA,
  });
  assert.equal(vertexVerified.status, "ready");
  assert.equal(vertexVerified.authState, "verified");

  const vertexPathChanged = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-2.5-pro"),
    transport: "sdk",
    active: true,
    env: { ...vertexEnvA, GOOGLE_APPLICATION_CREDENTIALS: credB },
  });
  assert.equal(vertexPathChanged.status, "ready");
  assert.equal(vertexPathChanged.authState, "unverified");

  writeFileSync(credA, JSON.stringify({ type: "authorized_user", client_id: "a-rotated" }));
  const vertexContentRotated = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-2.5-pro"),
    transport: "sdk",
    active: true,
    env: vertexEnvA,
  });
  assert.equal(vertexContentRotated.status, "ready");
  assert.equal(vertexContentRotated.authState, "unverified");

  // SDK: advisory auth failure latch -> unavailable, authState: "missing", blocksExecution: false!
  recordGeminiAuthFailure("sdk", "authentication", "Gemini API 401: API key invalid", digest1);
  const sdkFailed = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-2.5-pro"),
    transport: "sdk",
    active: true,
    env: sdkEnv,
  });
  assert.equal(sdkFailed.status, "unavailable");
  assert.equal(sdkFailed.authState, "missing");
  assert.equal(sdkFailed.blocksExecution, false);
  assert.match(sdkFailed.detail ?? "", /re-verifies automatically/);

  // Headless: missing agy -> blocksExecution: true with AGY_NOT_INSTALLED_REMEDY.
  const agyMissing = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-4-neon"),
    transport: "headless",
    active: true,
    locateAgy: async () => null,
  });
  assert.equal(agyMissing.status, "unavailable");
  assert.equal(agyMissing.authState, "missing");
  assert.equal(agyMissing.blocksExecution, true);
  assert.ok(agyMissing.detail?.includes(AGY_NOT_INSTALLED_REMEDY));

  // Headless: outdated agy -> blocksExecution: true with AGY_TOO_OLD_REMEDY.
  const agyOld = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-4-neon"),
    transport: "headless",
    active: true,
    locateAgy: async () => ({ path: "/usr/local/bin/agy" }),
    checkAgyVersion: async () => {
      throw new AgyVersionError("too-old", "1.4.0");
    },
  });
  assert.equal(agyOld.status, "unavailable");
  assert.equal(agyOld.authState, "not_applicable");
  assert.equal(agyOld.blocksExecution, true);
  assert.ok(agyOld.detail?.includes(AGY_TOO_OLD_REMEDY));

  // Headless: latched auth failures keep blocksExecution: false so retries never deadlock!
  const okAgy = {
    transport: "headless" as const,
    active: true,
    locateAgy: async () => ({ path: "/usr/local/bin/agy" }),
    checkAgyVersion: async () => "1.6.1",
  };
  for (const [kind, expectedRemedy] of [
    ["signed-out", AGY_SIGNED_OUT_REMEDY],
    ["interactive-prompt", GEMINI_INTERACTIVE_PROMPT_REMEDY],
    ["unsupported-account", GEMINI_UNSUPPORTED_ACCOUNT_REMEDY],
  ] as const) {
    recordGeminiAuthFailure("headless", kind, "failure");
    const latched = await resolveLocalInspectorCapability({
      execution: mkExecution("gemini", "gemini-4-neon"),
      ...okAgy,
    });
    assert.equal(latched.status, "unavailable");
    assert.equal(latched.authState, "missing");
    assert.equal(latched.blocksExecution, false, `${kind} latch must not block retries`);
    assert.ok(latched.message?.includes(expectedRemedy), kind);
    assert.match(latched.detail ?? "", /re-verifies Antigravity automatically/);
  }

  // Changing geminiTransport in Settings clears the advisory latch immediately.
  setLlmConfig({ geminiTransport: "sdk" });
  setLlmConfig({ geminiTransport: "headless" });

  // Headless: cached offeredAgyModelIds match (including legacy effort-suffixed id) -> ready.
  const cachedMatch = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-4-neon-high"),
    offeredAgyModelIds: ["gemini-4-neon", "gemini-4-carbon"],
    ...okAgy,
  });
  assert.equal(cachedMatch.status, "ready");
  assert.equal(cachedMatch.authState, "unverified");
  assert.equal(cachedMatch.blocksExecution, false);

  recordGeminiAuthVerified("headless");
  const cachedVerified = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-4-neon"),
    offeredAgyModelIds: ["gemini-4-neon"],
    ...okAgy,
  });
  assert.equal(cachedVerified.status, "ready");
  assert.equal(cachedVerified.authState, "verified");

  // Headless: cached offeredAgyModelIds mismatch -> warning disclosing D5 fallback.
  const cachedMismatch = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-2.5-pro"),
    offeredAgyModelIds: ["gemini-4-neon", "gemini-4-carbon"],
    ...okAgy,
  });
  assert.equal(cachedMismatch.status, "warning");
  assert.equal(cachedMismatch.blocksExecution, false);
  assert.match(cachedMismatch.message ?? "", /does not offer "gemini-2\.5-pro".*fall back/);

  // Headless: empty cache + API model ID (not in AGY_SHIPPED_MODELS) -> warning disclosing D5 fallback.
  const emptyCacheApi = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-2.5-pro"),
    offeredAgyModelIds: [],
    ...okAgy,
  });
  assert.equal(emptyCacheApi.status, "warning");
  assert.equal(emptyCacheApi.blocksExecution, false);
  assert.match(emptyCacheApi.message ?? "", /not a shipped Antigravity CLI model.*fall back/);

  // Headless: empty cache + shipped agy model ID -> warning (never false-positive ready).
  const emptyCacheShipped = await resolveLocalInspectorCapability({
    execution: mkExecution("gemini", "gemini-4-neon"),
    offeredAgyModelIds: [],
    ...okAgy,
  });
  assert.equal(emptyCacheShipped.status, "warning");
  assert.equal(emptyCacheShipped.blocksExecution, false);
  assert.match(emptyCacheShipped.message ?? "", /not yet cached.*may fall back/);
});

test("staged Persona repositoryAccess refusal copy reflects isGeminiLocalInspectorActive accurately", () => {
  const gated = personaRepositoryProviderRefusal(false);
  assert.equal(
    gated,
    "This Persona reads the repository, which currently requires Claude Code or Codex. Choose Claude Code or Codex for this Persona in Settings > Models or on the Persona.",
  );
  assert.doesNotMatch(gated, /Gemini is supported/);

  const active = personaRepositoryProviderRefusal(true);
  assert.equal(
    active,
    "Repository-reading Personas currently require Claude Code or Codex (Gemini is supported for Local Inspector reviews only). Choose Claude Code or Codex for this Persona in Settings > Models or on the Persona.",
  );
});

test("localRepositoryExecutor resolves executables by transport so Gemini SDK workloads do not require agy", async () => {
  const { localRepositoryExecutor } = await import("../src/server/workflows/repository-review.ts");
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
  const binaryCalls: string[] = [];
  const receivedBinaries: Array<{ transport: string | undefined; binary: string }> = [];

  const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore());
  const executor = await localRepositoryExecutor(
    service,
    {
      recordHome() {},
      async runProvider(launch) {
        receivedBinaries.push({
          transport: launch.request.execution.transport,
          binary: launch.binary,
        });
        throw new RepositoryCapabilityError("unsupported_transport");
      },
    },
    {
      nodeRuntime: async () => ({ command: process.execPath, env: {} }),
      binary: async (id) => {
        binaryCalls.push(id);
        if (id === "agy") throw new RepositoryCapabilityError("missing_binary");
        return `/fake/${id}`;
      },
      providerEnvironment: async () => ({}),
    },
  );
  // Swap materializer on the created executor for an in-memory lease so dispatch reaches providerBinary.
  const opts = (executor as unknown as {
    options: {
      materializer: {
        materialize: (identity: Record<string, string>) => Promise<{
          identity: Record<string, string>;
          descriptor: RepositoryViewDescriptor;
          objectDirectory: string;
          release: () => Promise<void>;
        }>;
      };
    };
  }).options;
  opts.materializer = {
    async materialize(identity) {
      return {
        identity,
        descriptor: { ...emptyView, snapshotDigest: identity.digest! },
        objectDirectory: "/tmp/obj",
        release: async () => {},
      };
    },
  };

  // 1. Gemini SDK transport reaches runProvider with binary "" without ever resolving `agy`.
  for await (const _ of executor.dispatch(
    baseInspectorRequest({
      workloadId: "wl-sdk-no-agy",
      execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
    }),
    AbortSignal.timeout(10_000),
  )) {
    // consume
  }
  assert.deepEqual(binaryCalls, ["git"]);
  assert.deepEqual(receivedBinaries, [{ transport: "sdk", binary: "" }]);

  // 2. Gemini headless transport resolves `agy` and fails closed with missing_binary when absent.
  let headlessResult: unknown;
  for await (const event of executor.dispatch(
    baseInspectorRequest({
      workloadId: "wl-headless-needs-agy",
      execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "headless" },
    }),
    AbortSignal.timeout(10_000),
  )) {
    if (event.type === "terminal") headlessResult = event.result;
  }
  assert.deepEqual(binaryCalls, ["git", "agy"]);
  assert.deepEqual(headlessResult, {
    status: "failed",
    code: "capability_mismatch",
    capabilityReason: "missing_binary",
  });
});

test("runtime capability, auth, and quota diagnostics name actionable Gemini remedies without generic Claude/Codex copy", () => {
  assert.ok(localInspectorCapabilityDiagnostic("missing_binary", "gemini", "headless").includes(AGY_NOT_INSTALLED_REMEDY));
  assert.ok(localInspectorCapabilityDiagnostic("unverified_build", "gemini", "headless").includes(AGY_TOO_OLD_REMEDY));
  assert.match(localInspectorCapabilityDiagnostic("unsupported_transport", "gemini", "sdk"), /Gemini.*Gen AI SDK.*Settings > Models/);

  const sdkAuth = localInspectorGeminiAuthDiagnostic("sdk", new Error("401 Unauthorized"));
  assert.match(sdkAuth, /GEMINI_API_KEY/);
  assert.doesNotMatch(sdkAuth, /codex login|\/login/);

  const headlessAuth = localInspectorGeminiAuthDiagnostic("headless", new Error("Authentication required"));
  assert.ok(headlessAuth.includes(AGY_SIGNED_OUT_REMEDY));

  const unsupportedAccount = localInspectorGeminiAuthDiagnostic(
    "headless",
    new Error("This client is no longer supported for Gemini Code Assist for individuals"),
  );
  assert.ok(unsupportedAccount.includes(GEMINI_UNSUPPORTED_ACCOUNT_REMEDY));

  const resetAt = Date.parse("2026-12-22T00:00:00.000Z");
  const headlessQuota = localInspectorQuotaDiagnostic("gemini", "headless", resetAt);
  assert.ok(headlessQuota.includes("2026-12-22T00:00:00.000Z"));
  assert.ok(headlessQuota.includes(AGY_QUOTA_REMEDY));
});

test("runSerialInspector fails closed with actionable Gemini diagnostics when gated or flag-off instead of opaque capability error", async () => {
  const { runSerialInspector } = await import("../src/server/workflows/local-inspector-serial.ts");
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  const { RepositoryReview } = await import("../src/server/workflows/repository-review.ts");
  const store = new WorkflowStore();
  const review = new RepositoryReview(store);
  const comparison = {
    head: "2".repeat(40),
    mergeBase: "1".repeat(40),
    baseRef: "refs/remotes/origin/main",
    baseTip: "1".repeat(40),
    empty: false,
    error: null,
  };
  const baseRuntime = {
    automatic: true,
    context: 0 as const,
    store,
    review,
    schedule: async <T,>(fn: () => Promise<T>) => fn(),
    signal: new AbortController().signal,
    authorized: () => true,
    runId: "run-serial-gem",
    nodeId: "inspect",
    attemptId: "attempt-serial-gem",
    submissionId: "submission-serial-gem",
    repoRoot: "/fixture",
    round: 1,
    segment: 1,
  };
  const input = {
    goal: "Review",
    previous: [],
    comparison,
    publicationTree: "3".repeat(40),
    timeoutMs: 60_000,
    threshold: "major" as const,
  };

  // Gated Gemini run
  const gated = await runSerialInspector({
    ...baseRuntime,
    resolve: async () => ({
      runner: { id: "gemini", source: "config", unknown: null },
      model: { id: "gemini-2.5-pro", source: "config", unsupported: null },
      effort: undefined,
    }),
  }, input);
  assert.equal(gated.kind, "incomplete");
  if (gated.kind === "incomplete") {
    assert.equal(gated.reason, "capability");
    assert.match(gated.repair ?? "", /Gemini.*Settings > Models/);
  }

  // Flag-off Gemini run (runner.unknown === "gemini")
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: false });
  const flagOff = await runSerialInspector({
    ...baseRuntime,
    resolve: async () => ({
      runner: { id: "claude", source: "default", unknown: "gemini" },
      model: { id: "claude-opus-5-5", source: "default", unsupported: null },
      effort: undefined,
    }),
  }, input);
  assert.equal(flagOff.kind, "incomplete");
  if (flagOff.kind === "incomplete") {
    assert.equal(flagOff.reason, "capability");
    assert.match(flagOff.repair ?? "", /Gemini integration preview is switched off.*Settings > Feature flags/);
  }
});

test("ordinary Local Inspector (WorkflowEngine without automatic recovery) fails closed with actionable Gemini diagnostics when gated or flag-off", async (t) => {
  const { WorkflowEngine } = await import("../src/server/workflows/engine.ts");
  const { seed, repository, capture, localExecutor } = await import("./helpers/local-inspector-accounting-fixture.ts");

  const waitFor = async (check: () => boolean, timeoutMs = 10_000) => {
    const started = performance.now();
    while (!check()) {
      if (performance.now() - started > timeoutMs) throw new Error("timed out waiting for ordinary Local Inspector run to block");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const runOrdinaryCase = async (
    id: string,
    setup: () => void,
  ): Promise<{ error: string; providerCalls: number; spent: number }> => {
    applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: true });
    applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-recovery", enabled: false });
    setup();

    const source = repository();
    t.after(() => rmSync(source.repo, { recursive: true, force: true }));
    const store = seed(id, source.repo);
    const submissionId = `submission-${id}`;
    const runId = `run-${id}`;
    // Capture with automatic = false so WorkflowEngine runs ordinary Local Inspector (`reviewLocally`).
    await capture(store, submissionId, source, true, false);

    let providerCalls = 0;
    const executor = localExecutor(store, async () => {
      providerCalls++;
      throw new Error("provider must not be invoked when capability preflight blocks");
    });
    const engine = new WorkflowEngine(store, undefined, {
      workflowPolicy: () => ({ ...DEFAULT_WORKFLOW_POLICY, checksEnabled: true, repoAllowlist: [source.repo] }),
      repositoryExecutor: executor,
    });
    t.after(async () => {
      await engine.stop();
    });

    engine.start();
    engine.activateSubmission(submissionId);
    await waitFor(() => store.getRun(runId)?.status === "blocked");

    const attempt = store.latestAttemptForNode(submissionId, "inspect");
    assert.ok(attempt);
    assert.equal(attempt.state, "error");
    return {
      error: attempt.error ?? "",
      providerCalls,
      spent: store.checkRunsSpent(runId, "inspector", null),
    };
  };

  // 1. Gated Gemini on headless transport (GEMINI_LOCAL_INSPECTOR_READY = false).
  const headless = await runOrdinaryCase("ord-gem-headless", () => {
    applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
    setLlmConfig({ geminiTransport: "headless" });
    setInspectorConfig({ enabled: true, localReview: true, runner: "gemini", model: "gemini-2.5-pro" });
  });
  assert.equal(headless.providerCalls, 0);
  assert.equal(headless.spent, 0);
  assert.match(headless.error, /Gemini \(Antigravity CLI headless transport\).*Settings > Models/);
  assert.doesNotMatch(headless.error, /Check the missing evidence and submit a fresh snapshot/);

  // 2. Gated Gemini on SDK transport (GEMINI_LOCAL_INSPECTOR_READY = false).
  const sdk = await runOrdinaryCase("ord-gem-sdk", () => {
    applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
    setLlmConfig({ geminiTransport: "sdk" });
    setInspectorConfig({ enabled: true, localReview: true, runner: "gemini", model: "gemini-2.5-pro" });
  });
  assert.equal(sdk.providerCalls, 0);
  assert.equal(sdk.spent, 0);
  assert.match(sdk.error, /Gemini \(Gen AI SDK transport\).*Settings > Models/);
  assert.doesNotMatch(sdk.error, /Check the missing evidence and submit a fresh snapshot/);

  // 3. gemini-integration feature flag disabled while Inspector is configured on Gemini.
  const flagOff = await runOrdinaryCase("ord-gem-flag-off", () => {
    applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
    setInspectorConfig({ enabled: true, localReview: true, runner: "gemini", model: "gemini-2.5-pro" });
    applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: false });
  });
  assert.equal(flagOff.providerCalls, 0);
  assert.equal(flagOff.spent, 0);
  assert.match(flagOff.error, /Gemini integration preview is switched off.*Settings > Feature flags.*Settings > Models/);
  assert.doesNotMatch(flagOff.error, /Check the missing evidence and submit a fresh snapshot/);
});
