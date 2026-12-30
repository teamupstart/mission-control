import { after, before, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { build } from "esbuild";
import {
  InspectorUnitProviderResultSchema,
  InspectorWorkloadProviderResultSchema,
  PersonaWorkloadRequestSchema,
  REPOSITORY_DEFAULT_BUDGETS,
  REPOSITORY_EVIDENCE_CAPABILITY,
  REPOSITORY_HISTORY_POLICY_V1,
  REPOSITORY_OPERATION_IDS,
  type GeminiWorkloadUsage,
  type PersonaWorkloadEvent,
  type PersonaWorkloadRequest,
  type RepositoryViewDescriptor,
} from "../src/shared/repository-access.ts";
import type {
  GeminiSdkGenerateRequest,
  GeminiSdkGenerateResponse,
} from "../src/server/workflows/persona-workload/gemini-sdk-provider.ts";
import { DEFAULT_WORKFLOW_POLICY } from "../src/shared/workflow.ts";
import { INSPECTOR_UNIT_REPLY_BYTES } from "../src/shared/inspector-review.ts";
import { estimateGeminiCostUsd, GEMINI_PRICE_VERSION } from "../src/shared/gemini-pricing.ts";
import { assertStrictJsonSchema } from "./helpers/strict-json-schema.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { settleRepositoryArtifacts } from "./helpers/repository-artifacts.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-gemini-sdk-repo-provider-");
process.env.MISSION_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const {
  clearGeminiAuthState,
  getInspectorConfig,
  resolveLocalInspectorCapability,
  setInspectorConfig,
} = await import("../src/server/inspector/config.ts");
const { getLlmConfig, setLlmConfig } = await import("../src/server/llm/config.ts");
const { GEMINI_SDK_NO_CREDENTIAL } = await import("../src/server/llm/gemini-sdk.ts");
const { providerJsonSchema } = await import("../src/server/llm/json-schema.ts");
const { isContextExhaustion, isUsageExhaustion, ProviderFailure } = await import("../src/server/llm/provider-failure.ts");
const { setLlmSpendSink } = await import("../src/server/llm/spend.ts");
const { recordSpendReport } = await import("../src/server/spend-ledger.ts");
const {
  repositoryCredentialKeys,
  repositoryProviderEnvironment,
  ReviewCredentialMemory,
} = await import("../src/server/workflows/persona-workload/credentials.ts");
const { LocalPersonaWorkloadExecutor } = await import("../src/server/workflows/persona-workload/executor.ts");
const {
  geminiSdkThinkingConfig,
  runGeminiSdkRepositoryWorkload,
  sanitizeGeminiJsonSchema,
} = await import("../src/server/workflows/persona-workload/gemini-sdk-provider.ts");
const { LocalRepositoryWorkloadOwnership, redactLaunchValues } = await import("../src/server/workflows/persona-workload/local-ownership.ts");
const {
  GEMINI_LOCAL_INSPECTOR_READY,
  ProviderTelemetryError,
  RepositoryCapabilityError,
  repositoryProviderError,
} = await import("../src/server/workflows/persona-workload/providers.ts");
const { RepositoryReview, reportRepositorySpend } = await import("../src/server/workflows/repository-review.ts");
const { runSerialInspector } = await import("../src/server/workflows/local-inspector-serial.ts");
const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
const { InspectorConfigPatchSchema, LlmConfigPatchSchema } = await import("../src/shared/protocol.ts");
const { seed, capture } = await import("./helpers/local-inspector-accounting-fixture.ts");

const priorInspector = InspectorConfigPatchSchema.parse(getInspectorConfig());
const priorLlm = LlmConfigPatchSchema.parse(getLlmConfig());
const restoreSpendSink = setLlmSpendSink((report) => {
  recordSpendReport(report);
});

const DEFAULT_GIT_BINARY =
  (process.platform === "darwin"
    ? [
        "/Library/Developer/CommandLineTools/usr/bin/git",
        "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
      ].find((candidate) => existsSync(candidate))
    : undefined) ?? "/usr/bin/git";

// Build current `src/repository-mcp/server.ts` and `src/repository-mcp/provider.ts` into a temp dir
// so tests always verify the checked-out source and pass on a fresh checkout.
const bundleRoot = tempDir("mission-gemini-sdk-mcp-bundle-");
const realMcpBundle = join(bundleRoot, "server.mjs");
const realProviderBundle = join(bundleRoot, "provider.mjs");

before(async () => {
  ensureNativeStateLockAddon();
  await Promise.all([
    build({
      entryPoints: ["src/repository-mcp/server.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      alias: { "@shared": "./src/shared" },
      banner: {
        js: 'import { createRequire as __mcCreateRequire } from "node:module"; const require = __mcCreateRequire(import.meta.url);',
      },
      outfile: realMcpBundle,
    }),
    build({
      entryPoints: ["src/repository-mcp/provider.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      mainFields: ["module", "main"],
      alias: { "@shared": "./src/shared" },
      banner: {
        js: 'import { createRequire as __mcCreateRequire } from "node:module"; const require = __mcCreateRequire(import.meta.url);',
      },
      outfile: realProviderBundle,
    }),
  ]);
});

beforeEach(() => {
  clearGeminiAuthState();
  applyFeatureFlagIntent({ kind: "flag", id: "gemini-integration", enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-recovery", enabled: true });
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
  rmSync(bundleRoot, { recursive: true, force: true });
});

class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

function createGitFixture(t: TestContext) {
  const repo = tempDir("mission-gemini-sdk-repo-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(DEFAULT_GIT_BINARY, ["-C", repo, ...args], {
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        HOME: repo,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "file.txt"), "alpha\nbeta\ngamma\n");
  writeFileSync(join(repo, ".env"), "SECRET_KEY=top-secret-fixture-value\n");
  git("add", "file.txt");
  git("commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const blob = git("rev-parse", "HEAD:file.txt");
  const snapshotDigest = "a".repeat(64);
  const descriptor: RepositoryViewDescriptor = {
    version: 1,
    snapshotDigest,
    policyVersion: 1,
    objectView: "fixture",
    head,
    base: null,
    indexTree: tree,
    worktreeTree: tree,
    historyPolicy: REPOSITORY_HISTORY_POLICY_V1,
    retainedRevisions: [{ id: head, tree, parents: [] }],
    frontier: [],
    retainedCommitCount: 1,
    retainedBlobBytes: 17,
    worktree: [
      { path: "file.txt", kind: "file", blob, binary: false, classifications: ["committed"] },
      { path: ".env", kind: "file", blob: null, binary: false, classifications: ["untracked", "sensitive_denied"] },
    ],
    index: [],
  };
  return { repo, objectDirectory: join(repo, ".git"), descriptor, snapshotDigest };
}

type GitFixture = ReturnType<typeof createGitFixture>;

interface SdkTestExecutorOptions {
  fixture?: GitFixture;
  materializer?: ConstructorParameters<typeof LocalPersonaWorkloadExecutor>[0]["materializer"];
  onRelease?: () => void;
  providerEnvironment?: ConstructorParameters<typeof LocalPersonaWorkloadExecutor>[0]["providerEnvironment"];
  provider?: (
    launch: Parameters<typeof runGeminiSdkRepositoryWorkload>[0],
  ) => ReturnType<typeof runGeminiSdkRepositoryWorkload>;
  deps?: Parameters<typeof runGeminiSdkRepositoryWorkload>[1];
}

function createSdkTestExecutor(options: SdkTestExecutorOptions) {
  const materializer: NonNullable<SdkTestExecutorOptions["materializer"]> =
    options.materializer ??
    (() => {
      if (!options.fixture) throw new Error("createSdkTestExecutor requires fixture or materializer");
      const { descriptor, objectDirectory } = options.fixture;
      return {
        materialize: async (identity) => ({
          identity,
          descriptor,
          objectDirectory,
          release: async () => {
            options.onRelease?.();
          },
        }),
      };
    })();
  return new LocalPersonaWorkloadExecutor({
    materializer,
    repositoryMcpBundle: realMcpBundle,
    nodeBinary: process.execPath,
    gitBinary: DEFAULT_GIT_BINARY,
    providerBinary: async () => "",
    providerEnvironment: options.providerEnvironment ?? (async () => ({ GEMINI_API_KEY: "fixture-key" })),
    providers: {
      gemini: options.provider ?? ((launch) => runGeminiSdkRepositoryWorkload(launch, options.deps)),
    },
  });
}

function createInspectorRequest(overrides: Partial<PersonaWorkloadRequest> = {}): PersonaWorkloadRequest {
  return PersonaWorkloadRequestSchema.parse({
    version: 1,
    workloadId: `wl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    attemptId: "att-1",
    submissionId: "sub-1",
    idempotencyKey: `idem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    accounting: { callId: "call-1", runId: "run-1", purpose: "inspector_review", attempt: 1 },
    execution: { provider: "gemini", model: "gemini-2.5-pro", effort: "medium", transport: "sdk" },
    prompt: "Review file.txt in the repository.",
    images: [],
    artifact: { locator: "fixture", digest: "a".repeat(64) },
    policy: { version: 1, operations: REPOSITORY_OPERATION_IDS },
    budgets: { ...REPOSITORY_DEFAULT_BUDGETS, attemptMs: 30_000 },
    deadline: Date.now() + 30_000,
    cancellationGeneration: 1,
    requiredCapability: REPOSITORY_EVIDENCE_CAPABILITY,
    ...overrides,
  });
}

test("Gemini SDK Local Inspector is active and schema/thinking helpers match Phase 1 spike", () => {
  assert.equal(GEMINI_LOCAL_INSPECTOR_READY, true);

  for (const [label, schema] of [
    ["workload", providerJsonSchema(InspectorWorkloadProviderResultSchema)],
    ["unit", providerJsonSchema(InspectorUnitProviderResultSchema)],
  ] as const) {
    const sanitized = sanitizeGeminiJsonSchema(schema);
    assertStrictJsonSchema(sanitized, `sanitized ${label}`);
    assert.equal("$schema" in sanitized, false);
    assert.equal(JSON.stringify(sanitized).includes('"exclusiveMinimum"'), false);
  }

  assert.deepEqual(geminiSdkThinkingConfig("gemini-2.5-pro", "low"), { thinkingBudget: 1024 });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-2.5-pro", "medium"), { thinkingBudget: 8192 });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-2.5-pro", "high"), { thinkingBudget: 24576 });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-2.5-pro", "xhigh"), { thinkingBudget: 32768 });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-3.1-pro-preview", "low"), { thinkingLevel: "LOW" });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-3.1-pro-preview", "medium"), { thinkingLevel: "MEDIUM" });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-3.1-pro-preview", "high"), { thinkingLevel: "HIGH" });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-3.1-pro-preview", "xhigh"), { thinkingLevel: "XHIGH" });
  assert.equal(geminiSdkThinkingConfig("gemini-2.5-pro", "max"), undefined);
  assert.equal(geminiSdkThinkingConfig("gemini-4-neon", "high"), undefined);
  assert.equal(geminiSdkThinkingConfig("gemini-2.5-pro", undefined), undefined);
});

test("Gemini SDK credential allowlist, least-privilege isolation, retry memory, and stderr redaction", async (t) => {
  assert.deepEqual(repositoryCredentialKeys("gemini"), [
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_APPLICATION_CREDENTIALS",
  ]);

  const noLogin = {
    readClaudeLogin: async () => assert.fail("Claude login must not be read"),
    readCodexLogin: async () => assert.fail("Codex login must not be read"),
  };

  // API key mode: forwards ONLY API-key env vars, strips unrelated secrets and unused Vertex vars.
  const apiEnv = await repositoryProviderEnvironment(
    "gemini",
    "",
    { transport: "sdk" },
    {
      ...noLogin,
      env: {
        GEMINI_API_KEY: "gem-secret-key-1234",
        ANTHROPIC_API_KEY: "anthropic-must-not-leak",
        MISSION_TOKEN: "daemon-secret-must-not-leak",
        GOOGLE_CLOUD_PROJECT: "unrelated-project",
      },
    },
  );
  assert.deepEqual(apiEnv, { GEMINI_API_KEY: "gem-secret-key-1234" });

  // Vertex mode: forwards ONLY Vertex keys, strips unrelated API keys and other secrets.
  const adcDir = tempDir("mission-gemini-adc-");
  t.after(() => rmSync(adcDir, { recursive: true, force: true }));
  const adcFile = join(adcDir, "adc.json");
  writeFileSync(adcFile, JSON.stringify({ type: "authorized_user", client_id: "v1" }));
  const vertexEnv = await repositoryProviderEnvironment(
    "gemini",
    "",
    { transport: "sdk" },
    {
      ...noLogin,
      env: {
        GOOGLE_GENAI_USE_VERTEXAI: "true",
        GOOGLE_CLOUD_PROJECT: "demo-project",
        GOOGLE_CLOUD_LOCATION: "us-central1",
        GOOGLE_APPLICATION_CREDENTIALS: adcFile,
        GEMINI_API_KEY: "unrelated-api-key",
        OPENAI_API_KEY: "openai-must-not-leak",
      },
    },
  );
  assert.deepEqual(vertexEnv, {
    GOOGLE_GENAI_USE_VERTEXAI: "true",
    GOOGLE_CLOUD_PROJECT: "demo-project",
    GOOGLE_CLOUD_LOCATION: "us-central1",
    GOOGLE_APPLICATION_CREDENTIALS: adcFile,
  });

  // Missing or incomplete credentials fail closed with GEMINI_SDK_NO_CREDENTIAL.
  for (const env of [{}, { GOOGLE_CLOUD_PROJECT: "project-without-vertex-flag" }]) {
    await assert.rejects(
      repositoryProviderEnvironment("gemini", "", { transport: "sdk" }, { ...noLogin, env }),
      (error: unknown) =>
        error instanceof ProviderFailure &&
        error.kind === "authentication" &&
        error.message === GEMINI_SDK_NO_CREDENTIAL,
    );
  }

  // Headless transport stays isolated from SDK-only keys (`GOOGLE_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI`)
  // and unrelated provider secrets while allowing OAuth-only (empty env) launches.
  assert.deepEqual(
    await repositoryProviderEnvironment(
      "gemini",
      "",
      { transport: "headless" },
      {
        ...noLogin,
        env: {
          GOOGLE_API_KEY: "sdk-only-must-not-forward-to-headless",
          GOOGLE_GENAI_USE_VERTEXAI: "true",
          ANTHROPIC_API_KEY: "anth-must-not-forward",
          MISSION_TOKEN: "daemon-secret-must-not-forward",
        },
      },
    ),
    {},
  );

  // ReviewCredentialMemory refuses resending a rejected API key without leaking it, and allows rotation.
  const memory = new ReviewCredentialMemory();
  await repositoryProviderEnvironment(
    "gemini",
    "",
    { transport: "sdk", credentials: memory },
    { ...noLogin, env: { GEMINI_API_KEY: "gem-bad-secret-0001" } },
  );
  memory.reject("Gemini API 401: API key invalid");
  assert.equal(memory.takeRetry(), true);
  await assert.rejects(
    repositoryProviderEnvironment(
      "gemini",
      "",
      { transport: "sdk", credentials: memory },
      { ...noLogin, env: { GEMINI_API_KEY: "gem-bad-secret-0001" } },
    ),
    (error: unknown) =>
      error instanceof ProviderFailure &&
      error.kind === "authentication" &&
      error.message.includes("GEMINI_API_KEY") &&
      !error.message.includes("gem-bad-secret-0001"),
  );
  assert.deepEqual(
    await repositoryProviderEnvironment(
      "gemini",
      "",
      { transport: "sdk", credentials: memory },
      { ...noLogin, env: { GEMINI_API_KEY: "gem-good-secret-0002" } },
    ),
    { GEMINI_API_KEY: "gem-good-secret-0002" },
  );

  // Vertex ADC file rotation in place updates digest and is permitted on retry.
  const vertexMemory = new ReviewCredentialMemory();
  const vertexOpts = {
    ...noLogin,
    env: {
      GOOGLE_GENAI_USE_VERTEXAI: "1",
      GOOGLE_CLOUD_PROJECT: "demo-project",
      GOOGLE_CLOUD_LOCATION: "us-central1",
      GOOGLE_APPLICATION_CREDENTIALS: adcFile,
    },
  };
  await repositoryProviderEnvironment("gemini", "", { transport: "sdk", credentials: vertexMemory }, vertexOpts);
  vertexMemory.reject("Gemini API 401: expired ADC");
  assert.equal(vertexMemory.takeRetry(), true);
  writeFileSync(adcFile, JSON.stringify({ type: "authorized_user", client_id: "v2-rotated" }));
  const rotatedVertex = await repositoryProviderEnvironment(
    "gemini",
    "",
    { transport: "sdk", credentials: vertexMemory },
    vertexOpts,
  );
  assert.equal(rotatedVertex.GOOGLE_APPLICATION_CREDENTIALS, adcFile);

  // local-ownership.ts redacts all 6 Gemini credential values from stderr.
  const stderr = redactLaunchValues(
    `leaked gem-secret-val goog-secret-val proj-secret loc-secret ${adcFile}`,
    {
      GEMINI_API_KEY: "gem-secret-val",
      GOOGLE_API_KEY: "goog-secret-val",
      GOOGLE_CLOUD_PROJECT: "proj-secret",
      GOOGLE_CLOUD_LOCATION: "loc-secret",
      GOOGLE_APPLICATION_CREDENTIALS: adcFile,
    },
  );
  assert.doesNotMatch(stderr, /gem-secret-val|goog-secret-val|proj-secret|loc-secret/);
  assert.equal(stderr.includes(adcFile), false);
});

test("exact 8-tool MCP inventory check rejects missing, extra, or duplicate tools and refuses unknown functionCalls", async () => {
  const req = createInspectorRequest();
  const baseLaunch = {
    request: req,
    binary: "",
    cwd: home,
    env: { GEMINI_API_KEY: "fixture-key-1234" },
    mcp: { command: process.execPath, args: [], env: {} },
    signal: AbortSignal.timeout(10_000),
  };

  for (const [label, tools] of [
    ["missing tool", REPOSITORY_OPERATION_IDS.slice(0, 7).map((name) => ({ name }))],
    ["extra tool", [...REPOSITORY_OPERATION_IDS, "run_command"].map((name) => ({ name }))],
    ["duplicate tool", [...REPOSITORY_OPERATION_IDS.slice(0, 7), "read"].map((name) => ({ name }))],
  ] as const) {
    let closed = false;
    await assert.rejects(
      runGeminiSdkRepositoryWorkload(baseLaunch, {
        createClient: () => ({
          models: {
            generateContent: async () => assert.fail("model must not be called on inventory mismatch"),
          },
        }),
        createMcpClient: () => ({
          listTools: async () => ({ tools }),
          callTool: async () => assert.fail("tool must not be called"),
          close: async () => {
            closed = true;
          },
        }),
      }),
      (error: unknown) => error instanceof RepositoryCapabilityError && error.reason === "tool_inventory",
      label,
    );
    assert.equal(closed, true, `${label}: mcpClient must be closed on inventory refusal`);
  }

  // Model emitting an unknown function call never reaches mcpClient.callTool.
  let mcpCalled = false;
  let capturedToolReply: unknown;
  let turn = 0;
  const result = await runGeminiSdkRepositoryWorkload(baseLaunch, {
    createClient: () => ({
      models: {
        generateContent: async (request: GeminiSdkGenerateRequest): Promise<GeminiSdkGenerateResponse> => {
          turn++;
          if (turn === 1) {
            return {
              responseId: "resp-1",
              functionCalls: [{ id: "fc-1", name: "run_shell", args: { cmd: "rm -rf /" } }],
              usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
            };
          }
          if (turn === 2) {
            capturedToolReply = request.contents.at(-1);
            return {
              responseId: "resp-2",
              text: "Understood, only read-only tools are permitted.",
              usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 10 },
            };
          }
          return {
            responseId: "resp-3",
            text: JSON.stringify({
              result: {
                kind: "inspector_verdict",
                verdict: { summary: "Clean", findings: [], resolved: [] },
              },
            }),
            usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 20 },
          };
        },
      },
    }),
    createMcpClient: () => ({
      listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
      callTool: async () => {
        mcpCalled = true;
        return { content: [{ type: "text", text: "{}" }] };
      },
      close: async () => {},
    }),
  });
  assert.equal(mcpCalled, false);
  assert.match(JSON.stringify(capturedToolReply), /Unknown or disallowed tool/);
  assert.deepEqual(result.verdict, { summary: "Clean", findings: [], resolved: [] });
});

test("ordinary Gemini SDK review runs two-stage finalization against real repository-mcp, seals audit, and records API spend", async (t) => {
  const fixture = createGitFixture(t);
  const requests: GeminiSdkGenerateRequest[] = [];
  let released = false;

  const executor = createSdkTestExecutor({
    fixture,
    onRelease: () => {
      released = true;
    },
    providerEnvironment: async () => ({ GEMINI_API_KEY: "fixture-ordinary-key" }),
    deps: {
      createClient: () => ({
        models: {
          generateContent: async (req): Promise<GeminiSdkGenerateResponse> => {
            requests.push(structuredClone(req));
            if (requests.length === 1) {
              return {
                responseId: "gem-ord-1",
                candidates: [
                  {
                    finishReason: "STOP",
                    content: {
                      role: "model",
                      parts: [
                        { thought: true, text: "Reading file.txt and checking denied .env." },
                        {
                              thoughtSignature: "sig-turn1-c1",
                              functionCall: { id: "c1", name: "read", args: { path: "file.txt", start: 0, length: 5 } },
                            },
                            {
                              thoughtSignature: "sig-turn1-c2",
                              functionCall: { id: "c2", name: "read", args: { path: ".env", start: 0, length: 5 } },
                            },
                          ],
                        },
                      },
                    ],
                    usageMetadata: {
                      promptTokenCount: 1000,
                      cachedContentTokenCount: 200,
                      candidatesTokenCount: 120,
                      thoughtsTokenCount: 80,
                    },
                  };
                }
                if (requests.length === 2) {
                  return {
                    responseId: "gem-ord-2",
                    candidates: [
                      {
                        finishReason: "STOP",
                        content: {
                          role: "model",
                          parts: [
                            {
                              thoughtSignature: "sig-turn2-summary",
                              text: "Verified file.txt; .env was denied as expected.",
                            },
                          ],
                        },
                      },
                    ],
                    usageMetadata: {
                      promptTokenCount: 1500,
                      cachedContentTokenCount: 500,
                      candidatesTokenCount: 60,
                      thoughtsTokenCount: 40,
                    },
                  };
                }
                return {
                  responseId: "gem-ord-3",
                  candidates: [
                    {
                      finishReason: "STOP",
                      content: {
                        role: "model",
                        parts: [
                          {
                            text: JSON.stringify({
                              result: {
                                kind: "inspector_verdict",
                                verdict: { summary: "Reviewed file.txt cleanly.", findings: [], resolved: [] },
                              },
                            }),
                          },
                        ],
                      },
                    },
                  ],
                  usageMetadata: {
                    promptTokenCount: 1600,
                    cachedContentTokenCount: 600,
                    candidatesTokenCount: 90,
                    thoughtsTokenCount: 10,
                  },
                };
          },
        },
      }),
    },
  });

  const req = createInspectorRequest({
    execution: { provider: "gemini", model: "gemini-2.5-pro", effort: "high", transport: "sdk" },
  });
  const events: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(req, AbortSignal.timeout(30_000))) {
    events.push(event);
  }

  assert.equal(released, true);
  assert.equal(requests.length, 3);
  // Stage 1 turns carry 8 sanitized functionDeclarations and NO responseJsonSchema.
  assert.equal(requests[0]!.config.tools?.[0]?.functionDeclarations.length, 8);
  assert.equal(requests[0]!.config.responseJsonSchema, undefined);
  assert.deepEqual(requests[0]!.config.thinkingConfig, { thinkingBudget: 24576 });
  // Conversation continuity: strict role alternation and preserved thought signatures across tool and finalization turns.
  assert.deepEqual(requests[0]!.contents.map((c) => c.role), ["user"]);
  assert.deepEqual(requests[1]!.contents.map((c) => c.role), ["user", "model", "user"]);
  assert.deepEqual(requests[2]!.contents.map((c) => c.role), ["user", "model", "user", "model", "user"]);
  assert.deepEqual(requests[1]!.contents[1]?.parts, [
    { thought: true, text: "Reading file.txt and checking denied .env." },
    {
      thoughtSignature: "sig-turn1-c1",
      functionCall: { id: "c1", name: "read", args: { path: "file.txt", start: 0, length: 5 } },
    },
    {
      thoughtSignature: "sig-turn1-c2",
      functionCall: { id: "c2", name: "read", args: { path: ".env", start: 0, length: 5 } },
    },
  ]);
  assert.equal(requests[1]!.contents[2]?.parts?.[0]?.functionResponse?.id, "c1");
  assert.equal(requests[1]!.contents[2]?.parts?.[0]?.functionResponse?.name, "read");
  assert.equal(requests[1]!.contents[2]?.parts?.[1]?.functionResponse?.id, "c2");
  assert.equal(requests[1]!.contents[2]?.parts?.[1]?.functionResponse?.name, "read");
  assert.deepEqual(requests[2]!.contents[1]?.parts, requests[1]!.contents[1]?.parts);
  assert.deepEqual(requests[2]!.contents[3]?.parts, [
    {
      thoughtSignature: "sig-turn2-summary",
      text: "Verified file.txt; .env was denied as expected.",
    },
  ]);
  // Stage 1 turn 2 received real repository-mcp responses for both file.txt (ok) and .env (denied_path).
  const toolResponses = JSON.stringify(requests[1]!.contents.at(-1));
  assert.match(toolResponses, /"status":"ok"/);
  assert.match(toolResponses, /alpha/);
  assert.match(toolResponses, /"code":"denied_path"/);
  assert.doesNotMatch(toolResponses, /top-secret-fixture-value/);
  // Stage 2 finalization turn carries responseMimeType + sanitized responseJsonSchema and NO tools.
  assert.equal(requests[2]!.config.tools, undefined);
  assert.equal(requests[2]!.config.responseMimeType, "application/json");
  assert.ok(requests[2]!.config.responseJsonSchema);
  assert.equal("$schema" in requests[2]!.config.responseJsonSchema, false);

  const queries = events.filter((e) => e.type === "repository_query");
  assert.equal(queries.length, 2);
  const terminal = events.at(-1)!;
  assert.equal(terminal.type, "terminal");
  if (terminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(terminal.result.status, "completed");
  assert.equal(terminal.result.actualModel, "gemini-2.5-pro");
  assert.equal(terminal.result.billing, "api");
  assert.equal(terminal.result.providerRunId, "gem-ord-3");

  // Summed canonical 5-field GeminiWorkloadUsage:
  // input = (1000-200) + (1500-500) + (1600-600) = 800 + 1000 + 1000 = 2800
  // cacheRead = 200 + 500 + 600 = 1300
  // reasoningOutput = 80 + 40 + 10 = 130
  // output = (120+80) + (60+40) + (90+10) = 200 + 100 + 100 = 400
  // cacheWrite = 0
  const expectedUsage: GeminiWorkloadUsage = {
    input_tokens: 2800,
    output_tokens: 400,
    reasoning_output_tokens: 130,
    cache_read_input_tokens: 1300,
    cache_creation_input_tokens: 0,
  };
  assert.deepEqual(terminal.result.usage, expectedUsage);

  reportRepositorySpend(req.execution, terminal.result, req.workloadId);
  const row = openDb()
    .prepare(
      `SELECT agent, model_id, input, output, reasoning_output, cache_read, cache_write, cost_known, cost_basis, pricing_version, cost_usd
       FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
    )
    .get("gem-ord-3") as Record<string, unknown> | undefined;
  assert.ok(row);
  assert.equal(row.agent, "gemini");
  assert.equal(row.model_id, "gemini-2.5-pro");
  assert.equal(row.input, 2800);
  assert.equal(row.output, 400);
  assert.equal(row.reasoning_output, 130);
  assert.equal(row.cache_read, 1300);
  assert.equal(row.cache_write, 0);
  assert.equal(row.cost_known, 1);
  assert.equal(row.cost_basis, "api-equivalent");
  assert.equal(row.pricing_version, GEMINI_PRICE_VERSION);
  assert.ok(Number(row.cost_usd) > 0);
});

test("multi-turn failures after a billable turn preserve canonical 5-field usage, actualModel, billing, and record spend", async (t) => {
  const fixture = createGitFixture(t);
  const turn1Usage = {
    promptTokenCount: 2000,
    cachedContentTokenCount: 400,
    candidatesTokenCount: 100,
    thoughtsTokenCount: 50,
  };
  const expectedTurn1: GeminiWorkloadUsage = {
    input_tokens: 1600,
    output_tokens: 150,
    reasoning_output_tokens: 50,
    cache_read_input_tokens: 400,
    cache_creation_input_tokens: 0,
  };

  type FailureCase = {
    name: string;
    turn2: (signal: AbortSignal) => Promise<GeminiSdkGenerateResponse>;
    expectedCode: string;
    expectedFailureKind?: string;
    expectedBilling?: "api" | "unknown";
    expectContextExhaustion?: boolean;
    expectUsageExhaustion?: boolean;
    expectedResetDelayMs?: number;
    expectedUsage: GeminiWorkloadUsage;
  };

  const cases: FailureCase[] = [
    {
      name: "MAX_TOKENS on turn 2",
      turn2: async () => ({
        responseId: "r2-max",
        candidates: [{ finishReason: "MAX_TOKENS", content: { role: "model", parts: [{ text: "partial" }] } }],
        usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 100, candidatesTokenCount: 200, thoughtsTokenCount: 25 },
      }),
      expectedCode: "provider_unavailable",
      expectedFailureKind: "token_exhausted",
      expectContextExhaustion: true,
      expectedUsage: {
        input_tokens: 2000,
        output_tokens: 375,
        reasoning_output_tokens: 75,
        cache_read_input_tokens: 500,
        cache_creation_input_tokens: 0,
      },
    },
    {
      name: "HTTP 400 context overflow on turn 2",
      turn2: async () => {
        throw new ApiError(400, "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).");
      },
      expectedCode: "provider_unavailable",
      expectedFailureKind: "token_exhausted",
      expectContextExhaustion: true,
      expectedUsage: expectedTurn1,
    },
    {
      name: "HTTP 400 non-overflow bad request on turn 2",
      turn2: async () => {
        throw new ApiError(400, "Invalid argument: unsupported schema constraint.");
      },
      expectedCode: "provider_unavailable",
      expectedFailureKind: undefined,
      expectedUsage: expectedTurn1,
    },
    {
      name: "HTTP 429 quota exhaustion on turn 2",
      turn2: async () => {
        throw new ApiError(429, 'You exceeded your current quota. {"retryDelay":"45s"}');
      },
      expectedCode: "provider_unavailable",
      expectedFailureKind: "token_exhausted",
      expectUsageExhaustion: true,
      expectedResetDelayMs: 45_000,
      expectedUsage: expectedTurn1,
    },
    {
      name: "HTTP 429 transient rate limit on turn 2",
      turn2: async () => {
        throw new ApiError(429, 'RESOURCE_EXHAUSTED: Rate limit exceeded. {"retryDelay":"12s"}');
      },
      expectedCode: "provider_unavailable",
      expectedFailureKind: "retryable",
      expectedResetDelayMs: 12_000,
      expectedUsage: expectedTurn1,
    },
    {
      name: "HTTP 429 Retry-After header format on turn 2",
      turn2: async () => {
        throw new ApiError(429, "Rate limit exceeded. Retry-After: 25s");
      },
      expectedCode: "provider_unavailable",
      expectedFailureKind: "retryable",
      expectedResetDelayMs: 25_000,
      expectedUsage: expectedTurn1,
    },
    {
      name: "HTTP 503 overloaded on turn 2",
      turn2: async () => {
        throw new ApiError(503, "The model is overloaded. Please retry in 8s.");
      },
      expectedCode: "provider_unavailable",
      expectedFailureKind: "retryable",
      expectedResetDelayMs: 8_000,
      expectedUsage: expectedTurn1,
    },
    {
      name: "promptFeedback.blockReason on turn 2",
      turn2: async () => ({
        responseId: "r2-blocked",
        promptFeedback: { blockReason: "SAFETY" },
        usageMetadata: { promptTokenCount: 400, cachedContentTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0 },
      }),
      expectedCode: "provider_unavailable",
      expectedFailureKind: undefined,
      expectedUsage: {
        input_tokens: 2000,
        output_tokens: 150,
        reasoning_output_tokens: 50,
        cache_read_input_tokens: 400,
        cache_creation_input_tokens: 0,
      },
    },
    {
      name: "mid-turn abort on turn 2",
      turn2: async (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
      expectedCode: "cancelled",
      expectedFailureKind: undefined,
      expectedBilling: "unknown",
      expectedUsage: expectedTurn1,
    },
  ];

  for (const scenario of cases) {
    const abortController = new AbortController();
    let released = false;
    let calls = 0;
    const executor = createSdkTestExecutor({
      fixture,
      onRelease: () => {
        released = true;
      },
      providerEnvironment: async () => ({ GEMINI_API_KEY: "fixture-fail-key" }),
      deps: {
        createClient: () => ({
          models: {
            generateContent: async (req): Promise<GeminiSdkGenerateResponse> => {
              calls++;
              if (calls === 1) {
                return {
                  responseId: "r1",
                  functionCalls: [{ id: "f1", name: "read", args: { path: "file.txt", start: 0, length: 5 } }],
                  usageMetadata: turn1Usage,
                };
              }
              if (scenario.name === "mid-turn abort on turn 2") {
                setImmediate(() => abortController.abort());
              }
              return scenario.turn2(req.config.abortSignal);
            },
          },
        }),
      },
    });

    const req = createInspectorRequest({
      execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
    });
    const beforeDispatchMs = Date.now();
    const events: PersonaWorkloadEvent[] = [];
    for await (const event of executor.dispatch(req, abortController.signal)) {
      events.push(event);
    }
    const afterDispatchMs = Date.now();
    const terminal = events.at(-1)!;
    assert.equal(terminal.type, "terminal", scenario.name);
    if (terminal.type !== "terminal") throw new Error("expected terminal");
    assert.equal(terminal.result.status, "failed", scenario.name);
    assert.equal(terminal.result.code, scenario.expectedCode, scenario.name);
    assert.equal(terminal.result.providerFailure, scenario.expectedFailureKind, scenario.name);
    const expectedBilling = scenario.expectedBilling ?? "api";
    assert.deepEqual(terminal.result.usage, scenario.expectedUsage, scenario.name);
    assert.equal(terminal.result.actualModel, "gemini-2.5-pro", scenario.name);
    assert.equal(terminal.result.billing, expectedBilling, scenario.name);
    assert.equal(released, true, `${scenario.name}: lease must be released`);

    if (scenario.expectContextExhaustion) {
      assert.equal(isContextExhaustion(terminal.result.diagnostic ?? ""), true, scenario.name);
    }
    if (scenario.expectUsageExhaustion) {
      assert.equal(isUsageExhaustion(terminal.result.diagnostic ?? ""), true, scenario.name);
      assert.equal(isContextExhaustion(terminal.result.diagnostic ?? ""), false, scenario.name);
    }
    if (scenario.expectedResetDelayMs !== undefined) {
      assert.equal(typeof terminal.result.resetAt, "number", scenario.name);
      const minExpected = beforeDispatchMs + scenario.expectedResetDelayMs - 500;
      const maxExpected = afterDispatchMs + scenario.expectedResetDelayMs + 500;
      assert.ok(
        terminal.result.resetAt! >= minExpected && terminal.result.resetAt! <= maxExpected,
        `${scenario.name}: resetAt ${terminal.result.resetAt} outside [${minExpected}, ${maxExpected}]`,
      );
    }

    reportRepositorySpend(req.execution, terminal.result, req.workloadId);
    const spendRow = openDb()
      .prepare(
        `SELECT input, output, reasoning_output, cache_read, cache_write, cost_known, cost_basis
         FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
      )
      .get(req.workloadId) as Record<string, unknown> | undefined;
    assert.ok(spendRow, `${scenario.name}: failed multi-turn spend must be recorded`);
    assert.equal(spendRow.input, scenario.expectedUsage.input_tokens, scenario.name);
    assert.equal(spendRow.output, scenario.expectedUsage.output_tokens, scenario.name);
    assert.equal(spendRow.reasoning_output, scenario.expectedUsage.reasoning_output_tokens, scenario.name);
    assert.equal(spendRow.cache_read, scenario.expectedUsage.cache_read_input_tokens, scenario.name);
    assert.equal(spendRow.cache_write, 0, scenario.name);
    assert.equal(spendRow.cost_known, expectedBilling === "api" ? 1 : 0, scenario.name);
    assert.equal(spendRow.cost_basis, expectedBilling === "api" ? "api-equivalent" : "unpriced", scenario.name);
  }
});

test("Stage 2 malformed or schema-invalid JSON emits spent persona_returned before invalid_verdict with spend recorded, and turn limit classifies as turn_limit", async (t) => {
  const fixture = createGitFixture(t);

  // 1a. Malformed JSON on Stage 2 -> spent `persona_returned` + `invalid_verdict` with usage preserved.
  const invalidExec = createSdkTestExecutor({
    fixture,
    deps: {
      createClient: () => {
        let turn = 0;
        return {
          models: {
            generateContent: async () => {
              turn++;
              if (turn === 1) {
                return {
                  responseId: "inv-1",
                  functionCalls: [{ id: "f1", name: "glob", args: {} }],
                  usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 20 },
                };
              }
              if (turn === 2) {
                return {
                  responseId: "inv-2",
                  text: "Done reading.",
                  usageMetadata: { promptTokenCount: 220, candidatesTokenCount: 15 },
                };
              }
              return {
                responseId: "inv-3",
                text: "{not-valid-json",
                usageMetadata: { promptTokenCount: 240, candidatesTokenCount: 10 },
              };
            },
          },
        };
      },
    },
  });

  const invalidEvents: PersonaWorkloadEvent[] = [];
  for await (const event of invalidExec.dispatch(createInspectorRequest(), AbortSignal.timeout(20_000))) {
    invalidEvents.push(event);
  }
  assert.ok(invalidEvents.some((e) => e.type === "persona_returned"), "invalid JSON must still record persona_returned");
  const invalidTerminal = invalidEvents.at(-1)!;
  assert.equal(invalidTerminal.type, "terminal");
  if (invalidTerminal.type === "terminal") {
    assert.equal(invalidTerminal.result.status, "failed");
    assert.equal(invalidTerminal.result.code, "invalid_verdict");
    assert.equal(invalidTerminal.result.billing, "api");
    assert.equal(invalidTerminal.result.actualModel, "gemini-2.5-pro");
    assert.equal(invalidTerminal.result.usage?.input_tokens, 660);
  }

  // 1b. Syntactically valid JSON that violates providerSchema -> reaches safeParse, fails with
  // `invalid_verdict`, preserves canonical 5-field usage, and records API-equivalent spend.
  const schemaInvalidPayload = JSON.stringify({
    result: {
      kind: "inspector_verdict",
      verdict: {
        summary: "Syntactically valid JSON that violates the inspector verdict schema.",
        findings: "not-an-array",
        resolved: [],
      },
    },
  });
  assert.doesNotThrow(() => JSON.parse(schemaInvalidPayload), "fixture payload must be valid JSON");
  assert.equal(
    InspectorWorkloadProviderResultSchema.safeParse(JSON.parse(schemaInvalidPayload)).success,
    false,
    "fixture payload must fail provider schema validation",
  );

  let schemaInvalidLeaseReleased = false;
  const schemaInvalidExec = createSdkTestExecutor({
    fixture,
    onRelease: () => {
      schemaInvalidLeaseReleased = true;
    },
    deps: {
      createClient: () => {
        let turn = 0;
        return {
          models: {
            generateContent: async () => {
              turn++;
              if (turn === 1) {
                return {
                  responseId: "schema-inv-1",
                  functionCalls: [{ id: "f1", name: "glob", args: {} }],
                  usageMetadata: {
                    promptTokenCount: 300,
                    cachedContentTokenCount: 50,
                    candidatesTokenCount: 30,
                    thoughtsTokenCount: 10,
                  },
                };
              }
              if (turn === 2) {
                return {
                  responseId: "schema-inv-2",
                  text: "Inspection complete.",
                  usageMetadata: {
                    promptTokenCount: 350,
                    cachedContentTokenCount: 50,
                    candidatesTokenCount: 25,
                    thoughtsTokenCount: 15,
                  },
                };
              }
              return {
                responseId: "schema-inv-3",
                text: schemaInvalidPayload,
                usageMetadata: {
                  promptTokenCount: 400,
                  cachedContentTokenCount: 100,
                  candidatesTokenCount: 45,
                  thoughtsTokenCount: 20,
                },
              };
            },
          },
        };
      },
    },
  });

  const schemaInvalidReq = createInspectorRequest({
    workloadId: "wl-schema-invalid-verdict",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
  });
  const schemaInvalidEvents: PersonaWorkloadEvent[] = [];
  for await (const event of schemaInvalidExec.dispatch(schemaInvalidReq, AbortSignal.timeout(20_000))) {
    schemaInvalidEvents.push(event);
  }
  assert.equal(schemaInvalidLeaseReleased, true, "schema-invalid run must release its lease");
  assert.ok(
    schemaInvalidEvents.some((e) => e.type === "persona_returned"),
    "schema-invalid JSON must still record persona_returned",
  );
  const schemaInvalidTerminal = schemaInvalidEvents.at(-1)!;
  assert.equal(schemaInvalidTerminal.type, "terminal");
  if (schemaInvalidTerminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(schemaInvalidTerminal.result.status, "failed");
  assert.equal(schemaInvalidTerminal.result.code, "invalid_verdict");
  assert.equal(schemaInvalidTerminal.result.providerRunId, "schema-inv-3");
  assert.equal(schemaInvalidTerminal.result.billing, "api");
  assert.equal(schemaInvalidTerminal.result.actualModel, "gemini-2.5-pro");
  assert.deepEqual(schemaInvalidTerminal.result.usage, {
    input_tokens: 850,
    output_tokens: 145,
    reasoning_output_tokens: 45,
    cache_read_input_tokens: 200,
    cache_creation_input_tokens: 0,
  });

  reportRepositorySpend(schemaInvalidReq.execution, schemaInvalidTerminal.result, schemaInvalidReq.workloadId);
  const schemaSpendRow = openDb()
    .prepare(
      `SELECT agent, model_id, input, output, reasoning_output, cache_read, cache_write, cost_known, cost_basis, pricing_version, cost_usd
       FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
    )
    .get("schema-inv-3") as Record<string, unknown> | undefined;
  assert.ok(schemaSpendRow, "schema-invalid Stage 2 spend must be recorded in usage_ledger");
  assert.equal(schemaSpendRow.agent, "gemini");
  assert.equal(schemaSpendRow.model_id, "gemini-2.5-pro");
  assert.equal(schemaSpendRow.input, 850);
  assert.equal(schemaSpendRow.output, 145);
  assert.equal(schemaSpendRow.reasoning_output, 45);
  assert.equal(schemaSpendRow.cache_read, 200);
  assert.equal(schemaSpendRow.cache_write, 0);
  assert.equal(schemaSpendRow.cost_known, 1);
  assert.equal(schemaSpendRow.cost_basis, "api-equivalent");
  assert.equal(schemaSpendRow.pricing_version, GEMINI_PRICE_VERSION);
  assert.ok(Number(schemaSpendRow.cost_usd) > 0);

  // 2. Exceeding attemptCalls + 3 turns -> ProviderFailure(turn_limit) with accumulated telemetry.
  const turnLimitReq = createInspectorRequest({
    budgets: { ...REPOSITORY_DEFAULT_BUDGETS, attemptCalls: 1, attemptMs: 30_000 },
  });
  let turns = 0;
  await assert.rejects(
    runGeminiSdkRepositoryWorkload(
      {
        request: turnLimitReq,
        binary: "",
        cwd: home,
        env: { GEMINI_API_KEY: "fixture-key" },
        mcp: { command: process.execPath, args: [], env: {} },
        signal: AbortSignal.timeout(10_000),
      },
      {
        createClient: () => ({
          models: {
            generateContent: async () => {
              turns++;
              return {
                responseId: `tl-${turns}`,
                functionCalls: [{ id: `c-${turns}`, name: "glob", args: {} }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
              };
            },
          },
        }),
        createMcpClient: () => ({
          listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
          callTool: async () => ({ content: [{ type: "text", text: '{"status":"ok","items":[]}' }] }),
          close: async () => {},
        }),
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof ProviderFailure);
      assert.equal(error.kind, "turn_limit");
      assert.equal(error.telemetry?.billing, "api");
      assert.equal(error.telemetry?.actualModel, "gemini-2.5-pro");
      assert.equal(error.telemetry?.usage?.input_tokens, 300);
      return true;
    },
  );
  // attemptCalls = 1 -> maxTurns = 4 -> maxToolTurns = 3 (reserving 1 turn for Stage 2)
  assert.equal(turns, 3);

  // 3. Adjacent exact turn-ceiling success: 3rd call finishes inspection, 4th call finalizes verdict!
  let exactTurns = 0;
  let stage2Request: GeminiSdkGenerateRequest | undefined;
  const exactCeilingResult = await runGeminiSdkRepositoryWorkload(
    {
      request: turnLimitReq,
      binary: "",
      cwd: home,
      env: { GEMINI_API_KEY: "fixture-key" },
      mcp: { command: process.execPath, args: [], env: {} },
      signal: AbortSignal.timeout(10_000),
    },
    {
      createClient: () => ({
        models: {
          generateContent: async (req): Promise<GeminiSdkGenerateResponse> => {
            exactTurns++;
            if (exactTurns === 1) {
              return {
                responseId: "ec-1",
                functionCalls: [{ id: "c-1", name: "glob", args: {} }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
              };
            }
            if (exactTurns === 2) {
              return {
                responseId: "ec-2",
                functionCalls: [{ id: "c-2", name: "read", args: { path: "file.txt", start: 0, length: 5 } }],
                usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 15 },
              };
            }
            if (exactTurns === 3) {
              return {
                responseId: "ec-3",
                text: "Inspection finished on the last allowed Stage 1 turn.",
                usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 20 },
              };
            }
            stage2Request = req;
            return {
              responseId: "ec-4",
              text: JSON.stringify({
                result: {
                  kind: "inspector_verdict",
                  verdict: { summary: "Completed at exact 4-turn ceiling.", findings: [], resolved: [] },
                },
              }),
              usageMetadata: { promptTokenCount: 160, candidatesTokenCount: 25 },
            };
          },
        },
      }),
      createMcpClient: () => ({
        listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
        callTool: async () => ({ content: [{ type: "text", text: '{"status":"ok","items":[]}' }] }),
        close: async () => {},
      }),
    },
  );
  assert.equal(exactTurns, 4, "must use 3 Stage 1 turns plus 1 reserved Stage 2 finalization turn");
  assert.equal(stage2Request?.config.tools, undefined);
  assert.equal(stage2Request?.config.responseMimeType, "application/json");
  assert.ok(stage2Request?.config.responseJsonSchema);
  assert.deepEqual(exactCeilingResult.verdict, {
    summary: "Completed at exact 4-turn ceiling.",
    findings: [],
    resolved: [],
  });
  assert.deepEqual(exactCeilingResult.usage, {
    input_tokens: 520,
    output_tokens: 70,
    reasoning_output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  });
});

test("daemon-side SDK auth readiness transitions unverified -> latched missing (non-blocking) -> verified on retry", async (t) => {
  const fixture = createGitFixture(t);
  let activeKey = "gem-key-revoked-0001";
  const mkExecution = {
    runner: { id: "gemini" as const, source: "config" as const, unknown: null },
    model: { id: "gemini-2.5-pro", source: "config" as const, unsupported: null },
    effort: undefined,
  };

  // 1. Key configured before any run -> ready, authState: "unverified".
  const initial = await resolveLocalInspectorCapability({
    execution: mkExecution,
    transport: "sdk",
    active: true,
    env: { GEMINI_API_KEY: activeKey },
  });
  assert.equal(initial.status, "ready");
  assert.equal(initial.authState, "unverified");
  assert.equal(initial.blocksExecution, false);

  const executor = createSdkTestExecutor({
    fixture,
    providerEnvironment: (provider, privateHome, review) =>
      repositoryProviderEnvironment(provider, privateHome, review, {
        env: { GEMINI_API_KEY: activeKey },
        readClaudeLogin: async () => null,
        readCodexLogin: async () => "",
      }),
    deps: {
      createClient: (auth) => ({
        models: {
          generateContent: async (req): Promise<GeminiSdkGenerateResponse> => {
            if (auth.kind === "api-key" && auth.apiKey === "gem-key-revoked-0001") {
              throw new ApiError(401, "API key not valid.");
            }
            if (req.config.responseJsonSchema) {
              return {
                responseId: "auth-ok-2",
                text: JSON.stringify({
                  result: {
                    kind: "inspector_verdict",
                    verdict: { summary: "Verified after key rotation.", findings: [], resolved: [] },
                  },
                }),
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
              };
            }
            if (req.contents.length === 1) {
              return {
                responseId: "auth-ok-1",
                functionCalls: [{ id: "f1", name: "glob", args: {} }],
                usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 10 },
              };
            }
            return { responseId: "auth-ok-1b", text: "Inspected.", usageMetadata: { promptTokenCount: 90, candidatesTokenCount: 10 } };
          },
        },
      }),
    },
  });

  // 2. First run fails with 401 -> daemon latches advisory auth failure (`blocksExecution: false`).
  const firstEvents: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(createInspectorRequest(), AbortSignal.timeout(20_000))) {
    firstEvents.push(event);
  }
  const firstTerminal = firstEvents.at(-1)!;
  assert.equal(firstTerminal.type, "terminal");
  if (firstTerminal.type === "terminal") {
    assert.equal(firstTerminal.result.status, "failed");
    assert.equal(firstTerminal.result.code, "provider_authentication_required");
    assert.equal(firstTerminal.result.providerFailure, "authentication");
  }
  const afterFailure = await resolveLocalInspectorCapability({
    execution: mkExecution,
    transport: "sdk",
    active: true,
    env: { GEMINI_API_KEY: activeKey },
  });
  assert.equal(afterFailure.status, "unavailable");
  assert.equal(afterFailure.authState, "missing");
  assert.equal(afterFailure.blocksExecution, false);

  // 3. Operator rotates key and retries -> workload completes and transitions readiness to `verified`.
  activeKey = "gem-key-valid-0002";
  const secondEvents: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(createInspectorRequest(), AbortSignal.timeout(20_000))) {
    secondEvents.push(event);
  }
  const secondTerminal = secondEvents.at(-1)!;
  assert.equal(secondTerminal.type, "terminal");
  if (secondTerminal.type === "terminal") {
    assert.equal(secondTerminal.result.status, "completed");
  }
  const afterRecovery = await resolveLocalInspectorCapability({
    execution: mkExecution,
    transport: "sdk",
    active: true,
    env: { GEMINI_API_KEY: activeKey },
  });
  assert.equal(afterRecovery.status, "ready");
  assert.equal(afterRecovery.authState, "verified");
  assert.equal(afterRecovery.blocksExecution, false);
});

test("large serial Local Inspector on Gemini SDK verifies byte-anchor, glob/verifyAbsence, base oldRanges, untruncated search, and recovery", async (t) => {
  {
    const priorKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "fixture-serial-gemini-key";
    t.after(() => {
      if (priorKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = priorKey;
    });
    setLlmConfig({ geminiTransport: "sdk" });
    setInspectorConfig({ enabled: true, localReview: true, runner: "gemini", model: "gemini-2.5-pro" });

    // Create a multi-file git repo exercising:
    // - deleted file (`removed.ts`, verified via read verifyAbsence)
    // - empty added file (`empty.txt`, verified via glob)
    // - modified file removing `legacyHelper` (requiring base oldRanges read + untruncated search)
    // - extra files large enough to force multiple serial content units + a synthesis unit!
    const repo = tempDir("mission-gemini-sdk-serial-repo-");
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      execFileSync(DEFAULT_GIT_BINARY, ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    writeFileSync(join(repo, "removed.ts"), "export const gone = 1;\n");
    writeFileSync(join(repo, "library.ts"), "export function legacyHelper() { return 1; }\n" + "// old line padding for multi-unit split\n".repeat(400));
    writeFileSync(join(repo, "consumer.ts"), "export const ok = true;\n");
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    rmSync(join(repo, "removed.ts"));
    writeFileSync(join(repo, "empty.txt"), "");
    writeFileSync(join(repo, "library.ts"), "export function replacement() { return 2; }\n" + "// new line padding for multi-unit split\n".repeat(400));
    writeFileSync(join(repo, "added.ts"), "export const added = 1;\n" + "// added file padding for multi-unit split\n".repeat(400));
    git("add", "-A");
    const tree = git("write-tree");
    const head = git("commit-tree", tree, "-p", base, "-m", "submission");
    git("update-ref", "HEAD", head);
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    const id = "gemini-sdk-serial-obligations";
    const store = seed(id, repo);
    const submissionId = `submission-${id}`;
    const runId = `run-${id}`;
    await capture(store, submissionId, { repo, base, head, tree }, true, true);

    const observed = {
      byteAnchorReads: 0,
      globCalls: 0,
      verifyAbsenceReads: 0,
      baseLayerReads: 0,
      searchCalls: 0,
      maxReplyBytes: 0,
      unitsProcessed: 0,
    };

    type ParsedAssignment = {
      unitId: string;
      role: "single" | "content" | "group" | "integration";
      items: Array<{
        id: string;
        anchor: { path: string; byte: number | "absence" | "empty" };
        searches?: string[];
        searchEdits?: number[][];
        edges?: Array<{ id: string }>;
        ranges?: Array<[string, number, number, string, number]>;
      }>;
    };

    const parseAssignment = (prompt: string): ParsedAssignment => {
      const startMarker = "\n<assignment>\n";
      const endMarker = "\n</assignment>";
      const start = prompt.indexOf(startMarker);
      const end = prompt.indexOf(endMarker, start + startMarker.length);
      assert.ok(start >= 0 && end > start, "serial prompt must contain <assignment> JSON");
      return JSON.parse(prompt.slice(start + startMarker.length, end)) as ParsedAssignment;
    };

    // Fake @google/genai client that inspects the assignment and issues real repository-mcp
    // tool calls satisfying every serial obligation (byte anchor, glob, verifyAbsence,
    // base oldRanges read, and untruncated search).
    const executor = createSdkTestExecutor({
      materializer: WorkflowRepositoryArtifactService.forRoot(store),
      providerEnvironment: (provider, privateHome, review) =>
        repositoryProviderEnvironment(provider, privateHome, review, {
          env: { GEMINI_API_KEY: "fixture-serial-gemini-key" },
          readClaudeLogin: async () => null,
          readCodexLogin: async () => "",
        }),
      provider: (launch) => {
          const assignment = parseAssignment(launch.request.prompt);
          observed.unitsProcessed++;
          const oldRanges = launch.request.inspectorUnit?.oldRanges ?? [];

          type PlannedCall = {
            id: string;
            name: string;
            args: Record<string, unknown>;
            itemId?: string;
            kind: "anchor_byte" | "anchor_empty" | "anchor_absence" | "search" | "base_old_range";
            searchEdits?: number[];
            defaultEdit?: number;
          };
          const plannedCalls: PlannedCall[] = [];
          let seq = 0;
          for (const item of assignment.items) {
            const defaultEdit = item.ranges?.[0]?.[4] ?? 0;
            if (item.anchor.byte === "empty") {
              plannedCalls.push({
                id: `fc-${++seq}`,
                name: "glob",
                args: { glob: item.anchor.path },
                itemId: item.id,
                kind: "anchor_empty",
              });
            } else if (item.anchor.byte === "absence") {
              plannedCalls.push({
                id: `fc-${++seq}`,
                name: "read",
                args: { path: item.anchor.path, verifyAbsence: true },
                itemId: item.id,
                kind: "anchor_absence",
              });
            } else {
              plannedCalls.push({
                id: `fc-${++seq}`,
                name: "read",
                args: { path: item.anchor.path, unit: "byte", start: item.anchor.byte, length: 1 },
                itemId: item.id,
                kind: "anchor_byte",
              });
            }
            for (const [sIdx, term] of (item.searches ?? []).entries()) {
              plannedCalls.push({
                id: `fc-${++seq}`,
                name: "search",
                args: { query: term, caseSensitive: true },
                itemId: item.id,
                kind: "search",
                searchEdits: item.searchEdits?.[sIdx],
                defaultEdit,
              });
            }
          }
          for (const range of oldRanges) {
            plannedCalls.push({
              id: `fc-${++seq}`,
              name: "read",
              args: {
                path: range.path,
                layer: "base",
                unit: "byte",
                start: range.start,
                length: Math.min(256, range.end - range.start),
              },
              kind: "base_old_range",
            });
          }

          let stageStep = 0;
          const evidenceByItem = new Map<string, string>();
          const interactions: Array<{ source: string; edit: number; consumer: string; disposition: "compatible"; reason: string }> = [];
          const seenCalls = new Set<string>();
          return runGeminiSdkRepositoryWorkload(launch, {
            createClient: () => ({
              models: {
                generateContent: async (req): Promise<GeminiSdkGenerateResponse> => {
                  stageStep++;
                  for (const content of req.contents) {
                    for (const part of content.parts ?? []) {
                      const fnRes = part.functionResponse;
                      if (!fnRes?.id || seenCalls.has(fnRes.id)) continue;
                      seenCalls.add(fnRes.id);
                      const plan = plannedCalls.find((p) => p.id === fnRes.id);
                      const res = fnRes.response as {
                        operationId?: string;
                        items?: Array<{ evidenceHandleId?: string }>;
                      };
                      if (!plan) continue;
                      if (plan.kind === "anchor_byte" && plan.itemId && res.items?.[0]?.evidenceHandleId) {
                        evidenceByItem.set(plan.itemId, res.items[0].evidenceHandleId);
                      } else if ((plan.kind === "anchor_empty" || plan.kind === "anchor_absence") && plan.itemId && res.operationId) {
                        evidenceByItem.set(plan.itemId, res.operationId);
                      } else if (plan.kind === "search" && plan.itemId) {
                        for (const hit of res.items ?? []) {
                          if (!hit.evidenceHandleId) continue;
                          const edits = plan.searchEdits?.length ? plan.searchEdits : [plan.defaultEdit ?? 0];
                          for (const edit of edits) {
                            interactions.push({
                              source: plan.itemId,
                              edit,
                              consumer: hit.evidenceHandleId,
                              disposition: "compatible",
                              reason: "Checked surviving caller",
                            });
                          }
                        }
                      }
                    }
                  }

                  if (!req.config.responseJsonSchema) {
                    if (stageStep === 1 && plannedCalls.length > 0) {
                      for (const call of plannedCalls) {
                        if (call.kind === "anchor_empty") observed.globCalls++;
                        else if (call.kind === "search") observed.searchCalls++;
                        else if (call.kind === "anchor_absence") observed.verifyAbsenceReads++;
                        else if (call.kind === "base_old_range") observed.baseLayerReads++;
                        else if (call.kind === "anchor_byte") observed.byteAnchorReads++;
                      }
                      return {
                        responseId: `ser-${observed.unitsProcessed}-1`,
                        functionCalls: plannedCalls.map((call) => ({
                          id: call.id,
                          name: call.name,
                          args: call.args,
                        })),
                        usageMetadata: { promptTokenCount: 400, cachedContentTokenCount: 50, candidatesTokenCount: 40, thoughtsTokenCount: 10 },
                      };
                    }
                    return {
                      responseId: `ser-${observed.unitsProcessed}-2`,
                      text: "Verified all required repository anchors and searches.",
                      usageMetadata: { promptTokenCount: 450, cachedContentTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
                    };
                  }

                  const verdict = {
                    version: 1,
                    unitId: assignment.unitId,
                    summary: `Verified ${assignment.role} unit cleanly.`,
                    saturated: false,
                    items: assignment.items.map((item) => ({
                      id: item.id,
                      assessment: `Verified ${item.anchor.path}.`,
                      evidence: evidenceByItem.get(item.id)!,
                      confirmed: item.edges?.map((edge) => edge.id) ?? [],
                    })),
                    interactions,
                    findings: [],
                    resolved: [],
                    gaps: [],
                  };
                  const replyText = JSON.stringify({ result: { kind: "inspector_unit_v1", verdict } });
                  observed.maxReplyBytes = Math.max(observed.maxReplyBytes, Buffer.byteLength(replyText));
                  return {
                    responseId: `ser-${observed.unitsProcessed}-3`,
                    text: replyText,
                    usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 120, candidatesTokenCount: 60, thoughtsTokenCount: 15 },
                  };
                },
              },
            }),
          });
      },
    });

    const attemptId = store.insertAttempt({
      id: `attempt-${id}`,
      submissionId,
      nodeId: "inspect",
      attempt: 1,
      state: "running",
      persona: null,
      inputFingerprint: "fp",
      now: Date.now(),
    }).id;
    const comparison = {
      head,
      mergeBase: base,
      baseRef: "refs/remotes/origin/main",
      baseTip: base,
      empty: false,
      error: null,
    };
    openDb()
      .prepare(`UPDATE workflow_runs SET status = 'running' WHERE id = ?`)
      .run(runId);
    openDb()
      .prepare(`UPDATE workflow_node_attempts SET check_run_slot = 'inspector' WHERE id = ?`)
      .run(attemptId);
    openDb()
      .prepare(`UPDATE workflow_submissions SET local_inspector_comparison_json = ? WHERE id = ?`)
      .run(JSON.stringify(comparison), submissionId);

    const sub = store.getSubmission(submissionId)!;
    const runRow = store.getRun(runId)!;
    assert.equal(runRow.status, "running");
    assert.equal(sub.status, "running");
    const review = new RepositoryReview(store, executor, () => ({
      ...DEFAULT_WORKFLOW_POLICY,
      checksEnabled: true,
      repoAllowlist: [repo],
    }));
    const ledgerBefore = openDb()
      .prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(cost_known), 0) AS priced FROM usage_ledger WHERE note_key = 'inspector:review' AND agent = 'gemini'`)
      .get() as { count: number; priced: number };
    const result = await runSerialInspector(
      {
        automatic: true,
        context: 0,
        // Window sized to force multiple content units + synthesis with base oldRanges!
        capacity: { window: 90_000 },
        store,
        review,
        schedule: async (fn) => fn(),
        resolve: async () => ({
          runner: { id: "gemini", source: "config", unknown: null },
          model: { id: "gemini-2.5-pro", source: "config", unsupported: null },
          effort: "low",
        }),
        signal: AbortSignal.timeout(60_000),
        authorized: () => true,
        runId,
        nodeId: "inspect",
        attemptId,
        submissionId,
        repoRoot: repo,
        round: sub.round,
        segment: sub.segment,
      },
      {
        goal: "Review the submitted change",
        previous: [],
        comparison,
        publicationTree: tree,
        timeoutMs: 60_000,
        threshold: "major",
      },
    );

    assert.equal(result.kind, "accepted", JSON.stringify(result));
    assert.ok(observed.unitsProcessed >= 3, `expected multi-unit + synthesis, got ${observed.unitsProcessed}`);
    assert.ok(observed.byteAnchorReads >= 2, "must exercise byte [offset, offset+1) anchor reads");
    assert.ok(observed.globCalls >= 1, "must exercise glob for empty worktree file");
    assert.ok(observed.verifyAbsenceReads >= 1, "must exercise verifyAbsence read for deleted file");
    assert.ok(observed.baseLayerReads >= 1, "must exercise base-layer oldRanges read in synthesis");
    assert.ok(observed.searchCalls >= 1, "must exercise untruncated search obligation");
    assert.ok(observed.maxReplyBytes <= INSPECTOR_UNIT_REPLY_BYTES, "reply must fit INSPECTOR_UNIT_REPLY_BYTES");

    const ledgerAfter = openDb()
      .prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(cost_known), 0) AS priced FROM usage_ledger WHERE note_key = 'inspector:review' AND agent = 'gemini'`)
      .get() as { count: number; priced: number };
    const addedRows = ledgerAfter.count - ledgerBefore.count;
    const addedPriced = ledgerAfter.priced - ledgerBefore.priced;
    assert.ok(addedRows >= observed.unitsProcessed);
    assert.equal(addedPriced, addedRows, "every Gemini SDK serial unit must record api-equivalent spend");
  }
});

test("serial Local Inspector automatic recovery on Gemini SDK: MAX_TOKENS split, invalid_verdict correct, 503 transportWake, and quota hold", async (t) => {
  {
    const priorKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "fixture-recovery-gemini-key";
    t.after(() => {
      if (priorKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = priorKey;
    });
    setLlmConfig({ geminiTransport: "sdk" });
    setInspectorConfig({ enabled: true, localReview: true, runner: "gemini", model: "gemini-2.5-pro" });

    const runScenario = async (mode: "max_tokens_split" | "invalid_verdict_correct" | "unsafe_verdict" | "transient_503" | "hard_quota") => {
      const repo = tempDir(`mission-gemini-sdk-rec-${mode}-`);
      t.after(() => rmSync(repo, { recursive: true, force: true }));
      const git = (...args: string[]) =>
        execFileSync(DEFAULT_GIT_BINARY, ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
          encoding: "utf8",
        }).trim();
      git("init", "-q");
      writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
      writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
      git("add", ".");
      const base = git("commit-tree", git("write-tree"), "-m", "base");
      writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
      writeFileSync(join(repo, "b.ts"), "export const b = 2;\n");
      git("add", ".");
      const tree = git("write-tree");
      const head = git("commit-tree", tree, "-p", base, "-m", "submission");
      git("update-ref", "HEAD", head);
      git("update-ref", "refs/remotes/origin/main", base);
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

      const id = `rec-${mode}`;
      const store = seed(id, repo);
      const submissionId = `submission-${id}`;
      const runId = `run-${id}`;
      await capture(store, submissionId, { repo, base, head, tree }, true, true);
      const attemptId = store.insertAttempt({
        id: `attempt-${id}`,
        submissionId,
        nodeId: "inspect",
        attempt: 1,
        state: "running",
        persona: null,
        inputFingerprint: "fp",
        now: Date.now(),
      }).id;
      const comparison = { head, mergeBase: base, baseRef: "refs/remotes/origin/main", baseTip: base, empty: false, error: null };
      openDb().prepare(`UPDATE workflow_runs SET status = 'running' WHERE id = ?`).run(runId);
      openDb().prepare(`UPDATE workflow_node_attempts SET check_run_slot = 'inspector' WHERE id = ?`).run(attemptId);
      openDb().prepare(`UPDATE workflow_submissions SET local_inspector_comparison_json = ? WHERE id = ?`).run(JSON.stringify(comparison), submissionId);

      let launches = 0;
      const executor = createSdkTestExecutor({
        materializer: WorkflowRepositoryArtifactService.forRoot(store),
        providerEnvironment: async () => ({ GEMINI_API_KEY: "fixture-recovery-gemini-key" }),
        provider: (launch) => {
            launches++;
            const currentLaunch = launches;
            const startMarker = "\n<assignment>\n";
            const endMarker = "\n</assignment>";
            const start = launch.request.prompt.indexOf(startMarker);
            const end = launch.request.prompt.indexOf(endMarker, start + startMarker.length);
            const assignment = JSON.parse(launch.request.prompt.slice(start + startMarker.length, end)) as {
              unitId: string;
              items: Array<{
                id: string;
                anchor: { path: string; byte: number };
                searches?: string[];
                searchEdits?: number[][];
                ranges?: Array<[string, number, number, string, number]>;
                edges?: Array<{ id: string }>;
              }>;
            };
            const plannedCalls = assignment.items.flatMap((item, idx) => {
              const defaultEdit = item.ranges?.[0]?.[4] ?? 0;
              return [
                {
                  id: `fc-r-${idx}`,
                  kind: "read" as const,
                  itemId: item.id,
                  name: "read",
                  args: { path: item.anchor.path, layer: "worktree", unit: "byte", start: item.anchor.byte, length: 1 },
                  edits: [defaultEdit],
                },
                ...(item.searches ?? []).map((query, sIdx) => ({
                  id: `fc-s-${idx}-${sIdx}`,
                  kind: "search" as const,
                  itemId: item.id,
                  name: "search",
                  args: { query, caseSensitive: true },
                  edits: item.searchEdits?.[sIdx]?.length ? item.searchEdits[sIdx]! : [defaultEdit],
                })),
              ];
            });
            const evidenceByItem = new Map<string, string>();
            const interactions: Array<{ source: string; edit: number; consumer: string; disposition: "compatible"; reason: string }> = [];
            const seenCalls = new Set<string>();
            let step = 0;
            return runGeminiSdkRepositoryWorkload(launch, {
              createClient: () => ({
                models: {
                  generateContent: async (req): Promise<GeminiSdkGenerateResponse> => {
                    step++;
                    for (const content of req.contents) {
                      for (const part of content.parts ?? []) {
                        const fnRes = part.functionResponse;
                        if (!fnRes?.id || seenCalls.has(fnRes.id)) continue;
                        seenCalls.add(fnRes.id);
                        const plan = plannedCalls.find((p) => p.id === fnRes.id);
                        const res = fnRes.response as { items?: Array<{ evidenceHandleId?: string }> } | undefined;
                        if (!plan) continue;
                        if (plan.kind === "read" && res?.items?.[0]?.evidenceHandleId) {
                          evidenceByItem.set(plan.itemId, res.items[0].evidenceHandleId);
                        } else if (plan.kind === "search") {
                          for (const hit of res?.items ?? []) {
                            if (!hit.evidenceHandleId) continue;
                            for (const edit of plan.edits) {
                              interactions.push({
                                source: plan.itemId,
                                edit,
                                consumer: hit.evidenceHandleId,
                                disposition: "compatible",
                                reason: "Checked surviving caller",
                              });
                            }
                          }
                        }
                      }
                    }
                    if (currentLaunch === 1 && mode === "max_tokens_split" && step === 1) {
                      return {
                        responseId: "split-max",
                        candidates: [{ finishReason: "MAX_TOKENS" }],
                        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 100 },
                      };
                    }
                    if (currentLaunch === 1 && mode === "transient_503") {
                      throw new ApiError(503, "Model overloaded. Retry-After: 5s");
                    }
                    if (currentLaunch === 1 && mode === "hard_quota") {
                      throw new ApiError(429, "You exceeded your current quota. Check your plan and billing.");
                    }
                    if (!req.config.responseJsonSchema) {
                      if (step === 1) {
                        return {
                          responseId: `m-${currentLaunch}-1`,
                          functionCalls: plannedCalls.map((c) => ({ id: c.id, name: c.name, args: c.args })),
                          usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 20 },
                        };
                      }
                      return { responseId: `m-${currentLaunch}-2`, text: "Ready.", usageMetadata: { promptTokenCount: 160, candidatesTokenCount: 10 } };
                    }
                    if (currentLaunch === 1 && mode === "unsafe_verdict") {
                      return {
                        responseId: "malformed-with-finding",
                        text: JSON.stringify({ result: { kind: "inspector_unit_v1", verdict: {
                          findings: [{ path: "a.ts", title: "A reported issue" }],
                        } } }),
                        usageMetadata: { promptTokenCount: 170, candidatesTokenCount: 10 },
                      };
                    }
                    if (currentLaunch === 1 && mode === "invalid_verdict_correct") {
                      return {
                        responseId: "corrupt-verdict",
                        text: "{invalid json",
                        usageMetadata: { promptTokenCount: 170, candidatesTokenCount: 10 },
                      };
                    }
                    return {
                      responseId: `m-${currentLaunch}-3`,
                      text: JSON.stringify({
                        result: {
                          kind: "inspector_unit_v1",
                          verdict: {
                            version: 1,
                            unitId: assignment.unitId,
                            summary: "Clean unit",
                            saturated: false,
                            items: assignment.items.map((item) => ({
                              id: item.id,
                              assessment: "Verified",
                              evidence: evidenceByItem.get(item.id)!,
                              confirmed: item.edges?.map((edge) => edge.id) ?? [],
                            })),
                            interactions,
                            findings: [],
                            resolved: [],
                            gaps: [],
                          },
                        },
                      }),
                      usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 30 },
                    };
                  },
                },
              }),
            });
        },
      });

      const sub = store.getSubmission(submissionId)!;
      const review = new RepositoryReview(store, executor, () => ({
        ...DEFAULT_WORKFLOW_POLICY,
        checksEnabled: true,
        repoAllowlist: [repo],
      }));
      const outcome = await runSerialInspector(
        {
          automatic: true,
          context: 0,
          store,
          review,
          schedule: async (fn) => fn(),
          resolve: async () => ({
            runner: { id: "gemini", source: "config", unknown: null },
            model: { id: "gemini-2.5-pro", source: "config", unsupported: null },
            effort: undefined,
          }),
          signal: AbortSignal.timeout(60_000),
          authorized: () => true,
          runId,
          nodeId: "inspect",
          attemptId,
          submissionId,
          repoRoot: repo,
          round: sub.round,
          segment: sub.segment,
        },
        {
          goal: "Review change",
          previous: [],
          comparison,
          publicationTree: tree,
          timeoutMs: 60_000,
          threshold: "major",
        },
      );
      return { outcome, launches };
    };

    // 1. MAX_TOKENS on combined unit -> binary split into 2 children + 1 integration = 4 total launches, accepted!
    const split = await runScenario("max_tokens_split");
    assert.equal(split.outcome.kind, "accepted", JSON.stringify(split));
    assert.equal(split.launches, 4);

    // 2. invalid_verdict on first attempt -> 1-shot `correct` recovery succeeds on launch 2!
    const corrected = await runScenario("invalid_verdict_correct");
    assert.equal(corrected.outcome.kind, "accepted", JSON.stringify(corrected));
    assert.equal(corrected.launches, 2);

    const unsafe = await runScenario("unsafe_verdict");
    assert.equal(unsafe.outcome.kind, "incomplete");
    assert.equal(unsafe.outcome.reason, "invalid_verdict");
    assert.equal(unsafe.launches, 1);

    // 3. Transient 503 -> persists transportWake backoff (`inspector_wait_persisted`)!
    const transient = await runScenario("transient_503");
    assert.equal(transient.outcome.kind, "inspector_wait_persisted");
    assert.equal(transient.launches, 1);

    // 4. Hard 429 quota exhaustion -> holds immediately (`incomplete`, `token_exhausted`, 0 retries)!
    const quota = await runScenario("hard_quota");
    assert.equal(quota.outcome.kind, "incomplete");
    if (quota.outcome.kind === "incomplete") {
      assert.equal(quota.outcome.reason, "token_exhausted");
      assert.match(quota.outcome.repair ?? "", /Gemini API quota is exhausted/);
    }
    assert.equal(quota.launches, 1);
  }
});

test("deadline enforcement bounds expired deadlines and stalled SDK/MCP promises that ignore cancellation", async (t) => {
  const fixture = createGitFixture(t);

  // 1. Already-expired deadline with non-aborted caller signal fails immediately without invoking model or MCP.
  let modelCalled = false;
  let mcpCreated = false;
  await assert.rejects(
    runGeminiSdkRepositoryWorkload(
      {
        request: createInspectorRequest({ deadline: Date.now() - 10 }),
        binary: "",
        cwd: home,
        env: { GEMINI_API_KEY: "fixture-key" },
        mcp: { command: process.execPath, args: [], env: {} },
        signal: new AbortController().signal,
      },
      {
        createClient: () => ({
          models: {
            generateContent: async () => {
              modelCalled = true;
              return {};
            },
          },
        }),
        createMcpClient: () => {
          mcpCreated = true;
          return {
            listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
            callTool: async () => ({ content: [{ type: "text", text: "{}" }] }),
            close: async () => {},
          };
        },
      },
    ),
    (error: unknown) => error instanceof ProviderTelemetryError && /aborted/i.test(error.message),
  );
  assert.equal(modelCalled, false);
  assert.equal(mcpCreated, false);

  // 2. Stalled SDK generateContent promise that completely ignores abortSignal is raced by provider deadlineTimer.
  let sdkStallMcpClosed = false;
  let sdkStallCalls = 0;
  const sdkStarted = performance.now();
  await assert.rejects(
    runGeminiSdkRepositoryWorkload(
      {
        request: createInspectorRequest({ deadline: Date.now() + 120 }),
        binary: "",
        cwd: home,
        env: { GEMINI_API_KEY: "fixture-key" },
        mcp: { command: process.execPath, args: [], env: {} },
        // Caller signal is never aborted; only the provider's internal deadline timer fires.
        signal: new AbortController().signal,
      },
      {
        createClient: () => ({
          models: {
            generateContent: async () => {
              sdkStallCalls++;
              if (sdkStallCalls === 1) {
                return {
                  responseId: "stall-1",
                  functionCalls: [{ id: "f1", name: "glob", args: {} }],
                  usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 10 },
                };
              }
              // Never resolves or listens to abortSignal.
              return new Promise<GeminiSdkGenerateResponse>(() => {});
            },
          },
        }),
        createMcpClient: () => ({
          listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
          callTool: async () => ({ content: [{ type: "text", text: '{"status":"ok","items":[]}' }] }),
          close: async () => {
            sdkStallMcpClosed = true;
          },
        }),
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof ProviderTelemetryError);
      assert.equal(error.telemetry?.actualModel, "gemini-2.5-pro");
      // Turn 2's generateContent was already dispatched when the deadline aborted it client-side,
      // so Turn 1's known tokens are preserved with billing marked "unknown".
      assert.equal(error.telemetry?.billing, "unknown");
      assert.deepEqual(error.telemetry?.usage, {
        input_tokens: 400,
        output_tokens: 50,
        reasoning_output_tokens: 10,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 0,
      });
      return true;
    },
  );
  assert.ok(performance.now() - sdkStarted < 2_000, "stalled SDK call must settle promptly at deadline");
  assert.equal(sdkStallMcpClosed, true, "MCP client must close when SDK call stalls past deadline");

  // 3. Stalled MCP callTool promise that ignores cancellation is raced by deadlineTimer, retains Turn 1 usage, and closes MCP.
  let mcpStallClosed = false;
  const mcpStarted = performance.now();
  await assert.rejects(
    runGeminiSdkRepositoryWorkload(
      {
        request: createInspectorRequest({ deadline: Date.now() + 120 }),
        binary: "",
        cwd: home,
        env: { GEMINI_API_KEY: "fixture-key" },
        mcp: { command: process.execPath, args: [], env: {} },
        signal: new AbortController().signal,
      },
      {
        createClient: () => ({
          models: {
            generateContent: async () => ({
              responseId: "mcp-stall-1",
              functionCalls: [{ id: "f1", name: "read", args: { path: "file.txt", start: 0, length: 5 } }],
              usageMetadata: { promptTokenCount: 300, cachedContentTokenCount: 50, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
            }),
          },
        }),
        createMcpClient: () => ({
          listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
          callTool: () => new Promise(() => {}),
          close: async () => {
            mcpStallClosed = true;
          },
        }),
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof ProviderTelemetryError);
      assert.deepEqual(error.telemetry?.usage, {
        input_tokens: 250,
        output_tokens: 25,
        reasoning_output_tokens: 5,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 0,
      });
      assert.equal(error.telemetry?.billing, "api");
      return true;
    },
  );
  assert.ok(performance.now() - mcpStarted < 2_000, "stalled MCP callTool must settle promptly at deadline");
  assert.equal(mcpStallClosed, true, "MCP client must close after stalled callTool hits deadline");

  // 4. End-to-end through LocalPersonaWorkloadExecutor: stalled SDK call reports terminal `deadline`, preserves usage, and releases lease.
  let leaseReleased = false;
  let execCalls = 0;
  const executor = createSdkTestExecutor({
    fixture,
    onRelease: () => {
      leaseReleased = true;
    },
    deps: {
      createClient: () => ({
        models: {
          generateContent: async () => {
            execCalls++;
            if (execCalls === 1) {
              return {
                responseId: "exec-dl-1",
                functionCalls: [{ id: "f1", name: "glob", args: {} }],
                usageMetadata: { promptTokenCount: 600, cachedContentTokenCount: 100, candidatesTokenCount: 30, thoughtsTokenCount: 10 },
              };
            }
            return new Promise<GeminiSdkGenerateResponse>(() => {});
          },
        },
      }),
    },
  });
  const dlReq = createInspectorRequest({
    deadline: Date.now() + 4_000,
    budgets: { ...REPOSITORY_DEFAULT_BUDGETS, attemptMs: 10_000 },
  });
  const dlEvents: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(dlReq, new AbortController().signal)) {
    dlEvents.push(event);
  }
  assert.equal(execCalls, 2, "Turn 1 must complete before Turn 2 stalls into deadline");
  const dlTerminal = dlEvents.at(-1)!;
  assert.equal(dlTerminal.type, "terminal");
  if (dlTerminal.type === "terminal") {
    assert.equal(dlTerminal.result.status, "failed");
    assert.equal(dlTerminal.result.code, "deadline");
    assert.equal(dlTerminal.result.billing, "unknown");
    assert.equal(dlTerminal.result.actualModel, "gemini-2.5-pro");
    assert.deepEqual(dlTerminal.result.usage, {
      input_tokens: 500,
      output_tokens: 40,
      reasoning_output_tokens: 10,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 0,
    });
  }
  assert.equal(leaseReleased, true);

  // 5. Stalled MCP startup (`createMcpClient` / connect) hits deadline in bounded time without calling the model.
  let startupModelCalled = false;
  const startupStarted = performance.now();
  await assert.rejects(
    runGeminiSdkRepositoryWorkload(
      {
        request: createInspectorRequest({ deadline: Date.now() + 120 }),
        binary: "",
        cwd: home,
        env: { GEMINI_API_KEY: "fixture-key" },
        mcp: { command: process.execPath, args: [], env: {} },
        signal: new AbortController().signal,
      },
      {
        createClient: () => ({
          models: {
            generateContent: async () => {
              startupModelCalled = true;
              return {};
            },
          },
        }),
        createMcpClient: () => new Promise(() => {}),
        closeGraceMs: 150,
      },
    ),
    (error: unknown) => error instanceof ProviderTelemetryError && /aborted/i.test(error.message),
  );
  assert.ok(performance.now() - startupStarted < 2_000, "stalled MCP startup must settle promptly at deadline");
  assert.equal(startupModelCalled, false);

  // 5b. Injected async MCP factory that resolves after cancellation has its late client closed via unified acquireMcpClient.
  let lateClientClosed = false;
  await assert.rejects(
    runGeminiSdkRepositoryWorkload(
      {
        request: createInspectorRequest({ deadline: Date.now() + 80 }),
        binary: "",
        cwd: home,
        env: { GEMINI_API_KEY: "fixture-key" },
        mcp: { command: process.execPath, args: [], env: {} },
        signal: new AbortController().signal,
      },
      {
        createClient: () => ({
          models: {
            generateContent: async () => {
              throw new Error("generateContent must not run for late-resolved MCP client");
            },
          },
        }),
        createMcpClient: async () => {
          await new Promise((resolve) => setTimeout(resolve, 160));
          return {
            listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
            callTool: async () => ({ content: [] }),
            close: async () => {
              lateClientClosed = true;
            },
          };
        },
        closeGraceMs: 500,
      },
    ),
    (error: unknown) => error instanceof ProviderTelemetryError && /aborted/i.test(error.message),
  );
  assert.equal(lateClientClosed, true, "client resolved after abort must be closed before acquireMcpClient settles");

  // 5c. Concurrent cancellation in the microtask window between factory resolution check and
  //     delivery to the caller closes the acquired MCP client exactly once, awaits async
  //     cleanup before rejecting, and runs zero model calls.
  for (const microtaskDepth of [0, 1, 2, 3]) {
    const abortController = new AbortController();
    let closeCount = 0;
    let closeFinished = false;
    let raceModelCalls = 0;
    await assert.rejects(
      runGeminiSdkRepositoryWorkload(
        {
          request: createInspectorRequest({ deadline: Date.now() + 10_000 }),
          binary: "",
          cwd: home,
          env: { GEMINI_API_KEY: "fixture-key" },
          mcp: { command: process.execPath, args: [], env: {} },
          signal: abortController.signal,
        },
        {
          createClient: () => ({
            models: {
              generateContent: async () => {
                raceModelCalls++;
                throw new Error("generateContent must not run when MCP acquisition loses cancellation race");
              },
            },
          }),
          createMcpClient: () => {
            const resolved = Promise.resolve({
              listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
              callTool: async () => ({ content: [] }),
              close: async () => {
                closeCount++;
                await new Promise((resolve) => setTimeout(resolve, 40));
                closeFinished = true;
              },
            });
            const scheduleAbort = (remaining: number) => {
              if (remaining <= 0) {
                abortController.abort(new Error(`concurrent-cancel-${microtaskDepth}`));
                return;
              }
              queueMicrotask(() => scheduleAbort(remaining - 1));
            };
            void resolved.then(() => scheduleAbort(microtaskDepth));
            return resolved;
          },
          closeGraceMs: 500,
        },
      ),
      (error: unknown) => error instanceof ProviderTelemetryError && /aborted/i.test(error.message),
    );
    assert.equal(
      closeCount,
      1,
      `microtaskDepth=${microtaskDepth}: concurrently acquired MCP client must be closed exactly once`,
    );
    assert.equal(
      closeFinished,
      true,
      `microtaskDepth=${microtaskDepth}: async MCP close must complete before workload rejects`,
    );
    assert.equal(raceModelCalls, 0, `microtaskDepth=${microtaskDepth}: no model calls after aborted acquisition`);
  }

  // 6. Stalled MCP inventory discovery (`listTools`) hits deadline in bounded time and still closes MCP.
  let listStallClosed = false;
  let listStallModelCalled = false;
  const listStarted = performance.now();
  await assert.rejects(
    runGeminiSdkRepositoryWorkload(
      {
        request: createInspectorRequest({ deadline: Date.now() + 120 }),
        binary: "",
        cwd: home,
        env: { GEMINI_API_KEY: "fixture-key" },
        mcp: { command: process.execPath, args: [], env: {} },
        signal: new AbortController().signal,
      },
      {
        createClient: () => ({
          models: {
            generateContent: async () => {
              listStallModelCalled = true;
              return {};
            },
          },
        }),
        createMcpClient: () => ({
          listTools: () => new Promise(() => {}),
          callTool: async () => ({ content: [{ type: "text", text: "{}" }] }),
          close: async () => {
            listStallClosed = true;
          },
        }),
      },
    ),
    (error: unknown) => error instanceof ProviderTelemetryError && /aborted/i.test(error.message),
  );
  assert.ok(performance.now() - listStarted < 2_000, "stalled listTools must settle promptly at deadline");
  assert.equal(listStallModelCalled, false);
  assert.equal(listStallClosed, true, "MCP client must close when listTools stalls past deadline");

  // 7. Stalled and rejected MCP teardown (`mcpClient.close`) both settle in bounded time and fail closed
  //    with `audit_unavailable` in LocalPersonaWorkloadExecutor when the audit seal never lands.
  for (const teardownMode of ["stalled", "rejected"] as const) {
    let teardownLeaseReleased = false;
    let closeInvoked = false;
    const teardownStarted = performance.now();
    const teardownExec = createSdkTestExecutor({
      fixture,
      onRelease: () => {
        teardownLeaseReleased = true;
      },
      deps: {
        closeGraceMs: 80,
        createClient: () => {
          let step = 0;
          return {
            models: {
              generateContent: async (): Promise<GeminiSdkGenerateResponse> => {
                step++;
                if (step === 1) {
                  return {
                    responseId: `td-${teardownMode}-1`,
                    text: "Ready to finalize.",
                    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 20 },
                  };
                }
                return {
                  responseId: `td-${teardownMode}-2`,
                  text: JSON.stringify({
                    result: {
                      kind: "inspector_verdict",
                      verdict: { summary: "Clean", findings: [], resolved: [] },
                    },
                  }),
                  usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 30 },
                };
              },
            },
          };
        },
        createMcpClient: () => ({
          listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
          callTool: async () => ({ content: [{ type: "text", text: '{"status":"ok","items":[]}' }] }),
          close: () => {
            closeInvoked = true;
            return teardownMode === "stalled"
              ? new Promise<void>(() => {})
              : Promise.reject(new Error("MCP close failed"));
          },
        }),
      },
    });
    const tdEvents: PersonaWorkloadEvent[] = [];
    for await (const event of teardownExec.dispatch(
      createInspectorRequest({
        deadline: Date.now() + 3_000,
        budgets: { ...REPOSITORY_DEFAULT_BUDGETS, attemptMs: 3_000 },
      }),
      new AbortController().signal,
    )) {
      tdEvents.push(event);
    }
    assert.ok(performance.now() - teardownStarted < 6_000, `${teardownMode} teardown must settle promptly`);
    assert.equal(closeInvoked, true, `${teardownMode}: mcpClient.close must be invoked`);
    assert.equal(teardownLeaseReleased, true, `${teardownMode}: lease must be released`);
    assert.ok(tdEvents.some((e) => e.type === "persona_returned"), `${teardownMode}: returned execution stays recorded`);
    const tdTerminal = tdEvents.at(-1)!;
    assert.equal(tdTerminal.type, "terminal", teardownMode);
    if (tdTerminal.type === "terminal") {
      assert.equal(tdTerminal.result.status, "failed", teardownMode);
      assert.equal(tdTerminal.result.code, "audit_unavailable", `${teardownMode}: missing seal must fail closed with audit_unavailable`);
      assert.equal(tdTerminal.result.billing, "api", teardownMode);
      assert.equal(tdTerminal.result.usage?.input_tokens, 260, teardownMode);
    }
  }
});

test("real default MCP client startup timeout bounds failure, terminates stalled child, and skips model calls", async (t) => {
  const stallDir = tempDir("mission-gemini-mcp-stall-");
  const pidFile = join(stallDir, "stall.pid");
  const stallScript = join(stallDir, "stall-mcp.mjs");
  writeFileSync(
    stallScript,
    [
      'import { writeFileSync } from "node:fs";',
      'writeFileSync(process.env.STALL_PID_FILE, String(process.pid));',
      "// Stay alive across stdin EOF without answering MCP initialize so only real termination stops it.",
      "process.stdin.resume();",
      "setInterval(() => {}, 60_000);",
    ].join("\n") + "\n",
  );
  let childPid: number | null = null;
  t.after(() => {
    if (childPid !== null) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // already exited
      }
    }
    rmSync(stallDir, { recursive: true, force: true });
  });

  let modelCalls = 0;
  const startedAt = Date.now();
  let caught: unknown;
  try {
    await runGeminiSdkRepositoryWorkload(
      {
        request: createInspectorRequest({ deadline: startedAt + 1_500 }),
        binary: "",
        cwd: home,
        env: { GEMINI_API_KEY: "fixture-key" },
        mcp: { command: process.execPath, args: [stallScript], env: { STALL_PID_FILE: pidFile } },
        signal: AbortSignal.timeout(10_000),
      },
      {
        createClient: () => ({
          models: {
            generateContent: async () => {
              modelCalls++;
              throw new Error("generateContent must not be called after MCP startup timeout");
            },
          },
        }),
      },
    );
  } catch (error) {
    caught = error;
  }

  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 8_000, `real MCP startup timeout must settle within bounded grace, took ${elapsedMs}ms`);
  assert.ok(caught instanceof ProviderTelemetryError, "real MCP startup timeout must throw ProviderTelemetryError");
  assert.equal(caught.telemetry, undefined, "no billable model turn occurred before MCP startup timeout");
  assert.match(caught.message, /aborted/i);
  assert.equal(modelCalls, 0, "no model calls may run after MCP startup timeout");

  assert.equal(existsSync(pidFile), true, "stalled MCP child must have spawned before timeout");
  childPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0, `expected positive child PID, got ${childPid}`);

  // `StdioClientTransport.close()` awaits child `close` after SIGTERM/SIGKILL, so childPid must already be gone.
  let alive = true;
  try {
    process.kill(childPid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      alive = false;
    } else {
      throw error;
    }
  }
  assert.equal(alive, false, `stalled MCP child process ${childPid} must be terminated on connect timeout`);
});

test("MCP callTool rejection forwards error response to the next turn, completes cleanly, and closes MCP (and unwinds immediately on abort)", async () => {
  const capturedRequests: GeminiSdkGenerateRequest[] = [];
  let closedNormal = false;
  let turn = 0;
  const result = await runGeminiSdkRepositoryWorkload(
    {
      request: createInspectorRequest(),
      binary: "",
      cwd: home,
      env: { GEMINI_API_KEY: "fixture-key" },
      mcp: { command: process.execPath, args: [], env: {} },
      signal: AbortSignal.timeout(10_000),
    },
    {
      createClient: () => ({
        models: {
          generateContent: async (req): Promise<GeminiSdkGenerateResponse> => {
            capturedRequests.push(structuredClone(req));
            turn++;
            if (turn === 1) {
              return {
                responseId: "mcp-err-1",
                functionCalls: [{ id: "fc-err", name: "read", args: { path: "file.txt", start: 0, length: 5 } }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
              };
            }
            if (turn === 2) {
              return {
                responseId: "mcp-err-2",
                text: "Noted tool failure; ready to finalize.",
                usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 15 },
              };
            }
            return {
              responseId: "mcp-err-3",
              text: JSON.stringify({
                result: {
                  kind: "inspector_verdict",
                  verdict: { summary: "Handled rejected MCP tool call.", findings: [], resolved: [] },
                },
              }),
              usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 20 },
            };
          },
        },
      }),
      createMcpClient: () => ({
        listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
        callTool: async () => {
          throw new Error("MCP connection reset during query");
        },
        close: async () => {
          closedNormal = true;
        },
      }),
    },
  );
  assert.equal(closedNormal, true);
  assert.equal(capturedRequests.length, 3);
  const forwarded = capturedRequests[1]!.contents.at(-1);
  assert.equal(forwarded?.role, "user");
  assert.deepEqual(forwarded?.parts?.[0]?.functionResponse, {
    id: "fc-err",
    name: "read",
    response: { error: "MCP connection reset during query" },
  });
  assert.deepEqual(result.verdict, {
    summary: "Handled rejected MCP tool call.",
    findings: [],
    resolved: [],
  });

  // When callTool rejects after abort, it must unwind immediately rather than feeding an error turn back to the model.
  const abortController = new AbortController();
  let closedAborted = false;
  let abortedTurns = 0;
  await assert.rejects(
    runGeminiSdkRepositoryWorkload(
      {
        request: createInspectorRequest(),
        binary: "",
        cwd: home,
        env: { GEMINI_API_KEY: "fixture-key" },
        mcp: { command: process.execPath, args: [], env: {} },
        signal: abortController.signal,
      },
      {
        createClient: () => ({
          models: {
            generateContent: async () => {
              abortedTurns++;
              return {
                responseId: "mcp-abort-1",
                functionCalls: [{ id: "fc-abort", name: "glob", args: {} }],
                usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 20 },
              };
            },
          },
        }),
        createMcpClient: () => ({
          listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
          callTool: async () => {
            abortController.abort(new Error("caller cancelled"));
            throw new Error("transport closed after abort");
          },
          close: async () => {
            closedAborted = true;
          },
        }),
      },
    ),
    (error: unknown) =>
      error instanceof ProviderTelemetryError && error.telemetry?.usage?.input_tokens === 200,
  );
  assert.equal(abortedTurns, 1, "must not make a second model call after abort during callTool");
  assert.equal(closedAborted, true);
});

test("default @google/genai client initializes for GOOGLE_API_KEY and Vertex AI without live network calls", async (t) => {
  // 1. Default client with GOOGLE_API_KEY as sole API credential (intercepting globalThis.fetch in-process).
  const fetchCalls: Array<{ url: string; apiKeyHeader: string | null }> = [];
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let fetchStep = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    fetchStep++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    fetchCalls.push({ url, apiKeyHeader: headers.get("x-goog-api-key") });
    const parts =
      fetchStep === 1
        ? [{ functionCall: { name: "glob", args: {} } }]
        : fetchStep === 2
          ? [{ text: "Done." }]
          : [
              {
                text: JSON.stringify({
                  result: {
                    kind: "inspector_verdict",
                    verdict: { summary: "Verified GOOGLE_API_KEY default client.", findings: [], resolved: [] },
                  },
                }),
              },
            ];
    return new Response(
      JSON.stringify({
        responseId: `def-api-${fetchStep}`,
        candidates: [{ finishReason: "STOP", content: { role: "model", parts } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const soleKeyResult = await runGeminiSdkRepositoryWorkload(
    {
      request: createInspectorRequest(),
      binary: "",
      cwd: home,
      env: { GOOGLE_API_KEY: "goog-sole-default-client-key" },
      mcp: { command: process.execPath, args: [], env: {} },
      signal: AbortSignal.timeout(10_000),
    },
    {
      // Omit createClient so the production `createDefaultGenAiClient` builds real `GoogleGenAI`.
      createMcpClient: () => ({
        listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
        callTool: async () => ({ content: [{ type: "text", text: '{"status":"ok","items":[]}' }] }),
        close: async () => {},
      }),
    },
  );
  assert.equal(fetchCalls.length, 3);
  assert.ok(fetchCalls.every((c) => c.apiKeyHeader === "goog-sole-default-client-key"));
  assert.deepEqual(soleKeyResult.verdict, {
    summary: "Verified GOOGLE_API_KEY default client.",
    findings: [],
    resolved: [],
  });

  // 2. Default client in Vertex AI mode constructs real `new GoogleGenAI({ vertexai: true, project, location })`,
  //    authenticates through GoogleAuth (no x-goog-api-key), targets the regional Vertex AI endpoint,
  //    completes both Stage 1 and Stage 2 cleanly, and closes MCP.
  const { GoogleAuth } = await import("google-auth-library");
  t.mock.method(
    GoogleAuth.prototype,
    "getRequestHeaders",
    async () => new Headers({ authorization: "Bearer fixture-vertex-token" }),
  );
  const vertexFetchCalls: Array<{ url: string; authorization: string | null; apiKeyHeader: string | null }> = [];
  let vertexFetchStep = 0;
  let vertexMcpClosed = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    vertexFetchStep++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    vertexFetchCalls.push({
      url,
      authorization: headers.get("authorization"),
      apiKeyHeader: headers.get("x-goog-api-key"),
    });
    const parts =
      vertexFetchStep === 1
        ? [{ functionCall: { id: "vtx-fc-1", name: "glob", args: {} } }]
        : vertexFetchStep === 2
          ? [{ text: "Vertex inspection complete." }]
          : [
              {
                text: JSON.stringify({
                  result: {
                    kind: "inspector_verdict",
                    verdict: { summary: "Verified Vertex AI default client.", findings: [], resolved: [] },
                  },
                }),
              },
            ];
    return new Response(
      JSON.stringify({
        responseId: `def-vtx-${vertexFetchStep}`,
        candidates: [{ finishReason: "STOP", content: { role: "model", parts } }],
        usageMetadata: { promptTokenCount: 150, cachedContentTokenCount: 25, candidatesTokenCount: 30, thoughtsTokenCount: 10 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const vertexResult = await runGeminiSdkRepositoryWorkload(
    {
      request: createInspectorRequest({
        execution: { provider: "gemini", model: "gemini-2.5-pro", effort: "low", transport: "sdk" },
      }),
      binary: "",
      cwd: home,
      env: {
        GOOGLE_GENAI_USE_VERTEXAI: "1",
        GOOGLE_CLOUD_PROJECT: "fixture-vertex-project",
        GOOGLE_CLOUD_LOCATION: "us-central1",
      },
      mcp: { command: process.execPath, args: [], env: {} },
      signal: AbortSignal.timeout(10_000),
    },
    {
      createMcpClient: () => ({
        listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
        callTool: async () => ({ content: [{ type: "text", text: '{"status":"ok","items":[]}' }] }),
        close: async () => {
          vertexMcpClosed = true;
        },
      }),
    },
  );
  assert.equal(vertexMcpClosed, true);
  assert.equal(vertexFetchCalls.length, 3);
  for (const call of vertexFetchCalls) {
    assert.match(
      call.url,
      /^https:\/\/us-central1-aiplatform\.googleapis\.com\/v1beta1\/projects\/fixture-vertex-project\/locations\/us-central1\/publishers\/google\/models\/gemini-2\.5-pro:generateContent/,
    );
    assert.equal(call.authorization, "Bearer fixture-vertex-token");
    assert.equal(call.apiKeyHeader, null);
  }
  assert.equal(vertexResult.actualModel, "gemini-2.5-pro");
  assert.equal(vertexResult.billing, "api");
  assert.deepEqual(vertexResult.verdict, {
    summary: "Verified Vertex AI default client.",
    findings: [],
    resolved: [],
  });
  assert.deepEqual(vertexResult.usage, {
    input_tokens: 375,
    output_tokens: 120,
    reasoning_output_tokens: 30,
    cache_read_input_tokens: 75,
    cache_creation_input_tokens: 0,
  });
});

test("non-retryable failure telemetry survives worker -> LocalRepositoryWorkloadOwnership.runProvider -> executor -> usage_ledger", async (t) => {
  const fixture = createGitFixture(t);
  const workerDir = tempDir("mission-gemini-ownership-worker-");
  t.after(() => rmSync(workerDir, { recursive: true, force: true }));

  for (const scenario of [
    {
      id: "http400",
      label: "non-overflow HTTP 400",
      turn2: async (): Promise<GeminiSdkGenerateResponse> => {
        throw new ApiError(400, "Invalid argument: unsupported schema field.");
      },
    },
    {
      id: "blocked",
      label: "promptFeedback.blockReason",
      turn2: async (): Promise<GeminiSdkGenerateResponse> => ({
        responseId: "own-blocked-2",
        promptFeedback: { blockReason: "SAFETY" },
        usageMetadata: { promptTokenCount: 200, cachedContentTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0 },
      }),
    },
  ] as const) {
    // 1. Run the real provider so `repositoryProviderError` encodes the exact worker stdout JSON.
    let calls = 0;
    let thrown: unknown;
    try {
      await runGeminiSdkRepositoryWorkload(
        {
          request: createInspectorRequest({ workloadId: `wl-own-${scenario.id}` }),
          binary: "",
          cwd: home,
          env: { GEMINI_API_KEY: "fixture-ownership-key" },
          mcp: { command: process.execPath, args: [], env: {} },
          signal: AbortSignal.timeout(10_000),
        },
        {
          createClient: () => ({
            models: {
              generateContent: async () => {
                calls++;
                if (calls === 1) {
                  return {
                    responseId: `own-${scenario.id}-1`,
                    functionCalls: [{ id: "f1", name: "glob", args: {} }],
                    usageMetadata: {
                      promptTokenCount: 1000,
                      cachedContentTokenCount: 200,
                      candidatesTokenCount: 100,
                      thoughtsTokenCount: 50,
                    },
                  };
                }
                return scenario.turn2();
              },
            },
          }),
          createMcpClient: () => ({
            listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
            callTool: async () => ({ content: [{ type: "text", text: '{"status":"ok","items":[]}' }] }),
            close: async () => {},
          }),
        },
      );
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof ProviderTelemetryError, `${scenario.label}: provider must throw ProviderTelemetryError`);
    assert.equal(thrown instanceof ProviderFailure, false, `${scenario.label}: must not be retryable ProviderFailure`);

    const encoded = repositoryProviderError(thrown);
    assert.equal(encoded.status, "failed", scenario.label);
    assert.equal(encoded.code, "provider_unavailable", scenario.label);
    assert.equal(encoded.providerFailure, undefined, `${scenario.label}: repositoryProviderError must omit providerFailure`);
    assert.equal(encoded.actualModel, "gemini-2.5-pro", scenario.label);
    assert.equal(encoded.billing, "api", scenario.label);

    const expectedUsage: GeminiWorkloadUsage =
      scenario.id === "http400"
        ? {
            input_tokens: 800,
            output_tokens: 150,
            reasoning_output_tokens: 50,
            cache_read_input_tokens: 200,
            cache_creation_input_tokens: 0,
          }
        : {
            input_tokens: 1000,
            output_tokens: 150,
            reasoning_output_tokens: 50,
            cache_read_input_tokens: 200,
            cache_creation_input_tokens: 0,
          };
    assert.deepEqual(encoded.usage, expectedUsage, scenario.label);

    // 2. Emit that exact encoded worker JSON from a real child process supervised by LocalRepositoryWorkloadOwnership.runProvider.
    const workerScript = join(workerDir, `worker-${scenario.id}.mjs`);
    writeFileSync(
      workerScript,
      `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(${JSON.stringify(JSON.stringify(encoded))}));\n`,
    );

    const store = seed(`own-${scenario.id}`, fixture.repo);
    const attemptId = store.insertAttempt({
      id: `att-own-${scenario.id}`,
      submissionId: `submission-own-${scenario.id}`,
      nodeId: "inspect",
      attempt: 1,
      state: "running",
      persona: null,
      inputFingerprint: "fp-own",
      now: Date.now(),
    }).id;
    const req = createInspectorRequest({
      workloadId: `wl-own-run-${scenario.id}`,
      attemptId,
      submissionId: `submission-own-${scenario.id}`,
      idempotencyKey: `idem-own-${scenario.id}`,
      accounting: { callId: `wl-own-run-${scenario.id}`, runId: `run-own-${scenario.id}`, purpose: "inspector_review", attempt: 1 },
    });
    store.insertLlmCall({
      id: req.workloadId,
      runId: req.accounting.runId,
      submissionId: req.submissionId,
      nodeAttemptId: attemptId,
      purpose: "inspector_review",
      runner: "gemini",
      model: "gemini-2.5-pro",
      effort: "medium",
      attempt: 1,
      state: "running",
      startedAt: Date.now(),
      finishedAt: null,
      durationMs: null,
      inputBytes: 100,
      outputBytes: 0,
      costUsd: null,
      errorCode: null,
    });
    store.startRepositoryWorkload(req, true);
    openDb()
      .prepare(`UPDATE workflow_repository_local_owners SET lease_id = ?, lease_nonce = ? WHERE workload_id = ?`)
      .run(`lease-own-${scenario.id}`, `nonce-own-${scenario.id}`, req.workloadId);

    const ownership = new LocalRepositoryWorkloadOwnership(store, (id) => id === req.workloadId);
    let ownershipError: unknown;
    const executor = createSdkTestExecutor({
      fixture,
      providerEnvironment: async () => ({ GEMINI_API_KEY: "fixture-ownership-key" }),
      provider: async (launch) => {
        try {
          return await ownership.runProvider(launch, { command: process.execPath, env: {} }, workerScript);
        } catch (error) {
          ownershipError = error;
          throw error;
        }
      },
    });

    const events: PersonaWorkloadEvent[] = [];
    for await (const event of executor.dispatch(req, AbortSignal.timeout(15_000))) {
      events.push(event);
    }
    assert.ok(ownershipError instanceof ProviderTelemetryError, `${scenario.label}: runProvider must throw ProviderTelemetryError`);
    assert.equal(ownershipError instanceof ProviderFailure, false, `${scenario.label}: runProvider must not throw ProviderFailure`);

    const terminal = events.at(-1)!;
    assert.equal(terminal.type, "terminal", scenario.label);
    if (terminal.type !== "terminal") throw new Error("expected terminal");
    assert.equal(terminal.result.status, "failed", scenario.label);
    assert.equal(terminal.result.code, "provider_unavailable", scenario.label);
    assert.equal(terminal.result.providerFailure, undefined, `${scenario.label}: no retryable classification`);
    assert.equal(terminal.result.actualModel, "gemini-2.5-pro", scenario.label);
    assert.equal(terminal.result.billing, "api", scenario.label);
    assert.deepEqual(terminal.result.usage, expectedUsage, scenario.label);

    reportRepositorySpend(req.execution, terminal.result, req.workloadId);
    const spendRow = openDb()
      .prepare(
        `SELECT agent, model_id, input, output, reasoning_output, cache_read, cache_write, cost_known, cost_basis, cost_usd
         FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
      )
      .get(req.workloadId) as Record<string, unknown> | undefined;
    assert.ok(spendRow, `${scenario.label}: failed-attempt spend must be recorded`);
    assert.equal(spendRow.agent, "gemini", scenario.label);
    assert.equal(spendRow.model_id, "gemini-2.5-pro", scenario.label);
    assert.equal(spendRow.input, expectedUsage.input_tokens, scenario.label);
    assert.equal(spendRow.output, expectedUsage.output_tokens, scenario.label);
    assert.equal(spendRow.reasoning_output, expectedUsage.reasoning_output_tokens, scenario.label);
    assert.equal(spendRow.cache_read, expectedUsage.cache_read_input_tokens, scenario.label);
    assert.equal(spendRow.cache_write, 0, scenario.label);
    assert.equal(spendRow.cost_known, 1, scenario.label);
    assert.equal(spendRow.cost_basis, "api-equivalent", scenario.label);
    assert.ok(Number(spendRow.cost_usd) > 0, scenario.label);
  }
});

test("incomplete or missing usageMetadata preserves known tokens with unknown billing and avoids zero-token rows", async (t) => {
  const fixture = createGitFixture(t);
  const verdictText = JSON.stringify({
    result: {
      kind: "inspector_verdict",
      verdict: { summary: "Reviewed file.txt.", findings: [], resolved: [] },
    },
  });

  const makeExecutor = (turns: readonly GeminiSdkGenerateResponse[]) =>
    createSdkTestExecutor({
      fixture,
      deps: {
        createClient: () => {
          let idx = 0;
          return {
            models: {
              generateContent: async () => turns[idx++]!,
            },
          };
        },
      },
    });

  // 1. Every turn omits usageMetadata (or fails normalization): usage is {} (no 5-zero fabrication),
  // billing is "unknown", and reportRepositorySpend writes no usage_ledger row.
  const allMissingReq = createInspectorRequest({
    workloadId: "wl-usage-all-missing",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
  });
  const allMissingEvents: PersonaWorkloadEvent[] = [];
  for await (const event of makeExecutor([
    { responseId: "all-miss-1", functionCalls: [{ id: "c1", name: "glob", args: {} }] },
    { responseId: "all-miss-2", text: "Inspection done.", usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 200 } },
    { responseId: "all-miss-3", text: verdictText },
  ]).dispatch(allMissingReq, AbortSignal.timeout(20_000))) {
    allMissingEvents.push(event);
  }
  const allMissingTerminal = allMissingEvents.at(-1)!;
  assert.equal(allMissingTerminal.type, "terminal");
  if (allMissingTerminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(allMissingTerminal.result.status, "completed");
  assert.deepEqual(allMissingTerminal.result.usage, {});
  assert.equal(allMissingTerminal.result.billing, "unknown");
  reportRepositorySpend(allMissingReq.execution, allMissingTerminal.result, allMissingReq.workloadId);
  const allMissingRow = openDb()
    .prepare(`SELECT 1 FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get("all-miss-3");
  assert.equal(allMissingRow, undefined, "all-missing usage must not write a $0 row");

  // 2. Intermediate turn omits usageMetadata while Turn 1 and Stage 2 report valid metadata:
  // preserves known tokens, sets billing to "unknown", and records unpriced tokens in usage_ledger.
  const midMissingReq = createInspectorRequest({
    workloadId: "wl-usage-mid-missing",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
  });
  const midMissingEvents: PersonaWorkloadEvent[] = [];
  for await (const event of makeExecutor([
    {
      responseId: "mid-miss-1",
      functionCalls: [{ id: "c1", name: "glob", args: {} }],
      usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 10 },
    },
    { responseId: "mid-miss-2", text: "Inspection done." },
    {
      responseId: "mid-miss-3",
      text: verdictText,
      usageMetadata: { promptTokenCount: 700, cachedContentTokenCount: 200, candidatesTokenCount: 60, thoughtsTokenCount: 20 },
    },
  ]).dispatch(midMissingReq, AbortSignal.timeout(20_000))) {
    midMissingEvents.push(event);
  }
  const midMissingTerminal = midMissingEvents.at(-1)!;
  assert.equal(midMissingTerminal.type, "terminal");
  if (midMissingTerminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(midMissingTerminal.result.status, "completed");
  assert.equal(midMissingTerminal.result.billing, "unknown");
  assert.deepEqual(midMissingTerminal.result.usage, {
    input_tokens: 900,
    output_tokens: 130,
    reasoning_output_tokens: 30,
    cache_read_input_tokens: 300,
    cache_creation_input_tokens: 0,
  });
  reportRepositorySpend(midMissingReq.execution, midMissingTerminal.result, midMissingReq.workloadId);
  const midMissingRow = openDb()
    .prepare(
      `SELECT input, output, reasoning_output, cache_read, cache_write, cost_known, cost_basis, cost_usd, pricing_version
       FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
    )
    .get("mid-miss-3") as Record<string, unknown> | undefined;
  assert.ok(midMissingRow, "intermediate-missing run must preserve known tokens in usage_ledger");
  assert.equal(midMissingRow.input, 900);
  assert.equal(midMissingRow.output, 130);
  assert.equal(midMissingRow.reasoning_output, 30);
  assert.equal(midMissingRow.cache_read, 300);
  assert.equal(midMissingRow.cache_write, 0);
  assert.equal(midMissingRow.cost_known, 0);
  assert.equal(midMissingRow.cost_basis, "unpriced");
  assert.equal(midMissingRow.cost_usd, 0);
  assert.equal(midMissingRow.pricing_version, "");

  // 3. Final Stage 2 turn omits usageMetadata while Stage 1 turns report valid metadata:
  // preserves Stage 1 known tokens, sets billing to "unknown", and records unpriced tokens.
  const finalMissingReq = createInspectorRequest({
    workloadId: "wl-usage-final-missing",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
  });
  const finalMissingEvents: PersonaWorkloadEvent[] = [];
  for await (const event of makeExecutor([
    {
      responseId: "fin-miss-1",
      functionCalls: [{ id: "c1", name: "glob", args: {} }],
      usageMetadata: { promptTokenCount: 400, cachedContentTokenCount: 50, candidatesTokenCount: 30, thoughtsTokenCount: 5 },
    },
    {
      responseId: "fin-miss-2",
      text: "Inspection done.",
      usageMetadata: { promptTokenCount: 450, cachedContentTokenCount: 50, candidatesTokenCount: 25, thoughtsTokenCount: 10 },
    },
    { responseId: "fin-miss-3", text: verdictText },
  ]).dispatch(finalMissingReq, AbortSignal.timeout(20_000))) {
    finalMissingEvents.push(event);
  }
  const finalMissingTerminal = finalMissingEvents.at(-1)!;
  assert.equal(finalMissingTerminal.type, "terminal");
  if (finalMissingTerminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(finalMissingTerminal.result.status, "completed");
  assert.equal(finalMissingTerminal.result.billing, "unknown");
  assert.deepEqual(finalMissingTerminal.result.usage, {
    input_tokens: 750,
    output_tokens: 70,
    reasoning_output_tokens: 15,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 0,
  });
  reportRepositorySpend(finalMissingReq.execution, finalMissingTerminal.result, finalMissingReq.workloadId);
  const finalMissingRow = openDb()
    .prepare(
      `SELECT input, output, reasoning_output, cache_read, cost_known, cost_basis, cost_usd
       FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
    )
    .get("fin-miss-3") as Record<string, unknown> | undefined;
  assert.ok(finalMissingRow, "final-missing run must preserve Stage 1 known tokens in usage_ledger");
  assert.equal(finalMissingRow.input, 750);
  assert.equal(finalMissingRow.output, 70);
  assert.equal(finalMissingRow.reasoning_output, 15);
  assert.equal(finalMissingRow.cache_read, 100);
  assert.equal(finalMissingRow.cost_known, 0);
  assert.equal(finalMissingRow.cost_basis, "unpriced");
  assert.equal(finalMissingRow.cost_usd, 0);

  // 4. Failed multi-turn run after partial usage (Turn 1 valid, Turn 2 missing metadata, Turn 3 HTTP 400):
  // preserves Turn 1 usage with billing "unknown" so spend ledger stays unpriced.
  const partialFailReq = createInspectorRequest({
    workloadId: "wl-usage-partial-fail",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
  });
  let partialFailTurn = 0;
  const partialFailExec = createSdkTestExecutor({
    fixture,
    deps: {
      createClient: () => ({
        models: {
          generateContent: async () => {
            partialFailTurn++;
            if (partialFailTurn === 1) {
              return {
                responseId: "pf-1",
                functionCalls: [{ id: "c1", name: "glob", args: {} }],
                usageMetadata: { promptTokenCount: 600, cachedContentTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 10 },
              };
            }
            if (partialFailTurn === 2) {
              return { responseId: "pf-2", text: "Done." };
            }
            throw new ApiError(400, "Invalid argument on finalization.");
          },
        },
      }),
    },
  });
  const partialFailEvents: PersonaWorkloadEvent[] = [];
  for await (const event of partialFailExec.dispatch(partialFailReq, AbortSignal.timeout(20_000))) {
    partialFailEvents.push(event);
  }
  const partialFailTerminal = partialFailEvents.at(-1)!;
  assert.equal(partialFailTerminal.type, "terminal");
  if (partialFailTerminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(partialFailTerminal.result.status, "failed");
  assert.equal(partialFailTerminal.result.billing, "unknown");
  assert.deepEqual(partialFailTerminal.result.usage, {
    input_tokens: 500,
    output_tokens: 60,
    reasoning_output_tokens: 10,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 0,
  });
  reportRepositorySpend(partialFailReq.execution, partialFailTerminal.result, partialFailReq.workloadId);
  const partialFailRow = openDb()
    .prepare(`SELECT input, output, cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get(partialFailReq.workloadId) as Record<string, unknown> | undefined;
  assert.ok(partialFailRow);
  assert.equal(partialFailRow.input, 500);
  assert.equal(partialFailRow.output, 60);
  assert.equal(partialFailRow.cost_known, 0);
  assert.equal(partialFailRow.cost_basis, "unpriced");
  assert.equal(partialFailRow.cost_usd, 0);
});

test("returned modelVersion drives actualModel and pricing on completed and failed runs, with requested model fallback", async (t) => {
  const fixture = createGitFixture(t);
  const verdictText = JSON.stringify({
    result: {
      kind: "inspector_verdict",
      verdict: { summary: "Reviewed file.txt.", findings: [], resolved: [] },
    },
  });
  const usage = { promptTokenCount: 10_000, cachedContentTokenCount: 2_000, candidatesTokenCount: 1_000, thoughtsTokenCount: 200 };

  const runScenario = async (opts: {
    workloadId: string;
    responseId: string;
    modelVersion?: string;
    failOnTurn2?: boolean;
  }) => {
    let turn = 0;
    const exec = createSdkTestExecutor({
      fixture,
      deps: {
        createClient: () => ({
          models: {
            generateContent: async (): Promise<GeminiSdkGenerateResponse> => {
              turn++;
              const mv = opts.modelVersion !== undefined ? { modelVersion: opts.modelVersion } : {};
              if (turn === 1) {
                return {
                  responseId: `${opts.responseId}-1`,
                  ...mv,
                  functionCalls: [{ id: "c1", name: "glob", args: {} }],
                  usageMetadata: usage,
                };
              }
              if (opts.failOnTurn2) {
                throw new ApiError(400, "Invalid argument after billable turn.");
              }
              if (turn === 2) {
                return { responseId: `${opts.responseId}-2`, ...mv, text: "Done.", usageMetadata: usage };
              }
              return { responseId: opts.responseId, ...mv, text: verdictText, usageMetadata: usage };
            },
          },
        }),
      },
    });
    const req = createInspectorRequest({
      workloadId: opts.workloadId,
      execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
    });
    const events: PersonaWorkloadEvent[] = [];
    for await (const event of exec.dispatch(req, AbortSignal.timeout(20_000))) {
      events.push(event);
    }
    const terminal = events.at(-1)!;
    assert.equal(terminal.type, "terminal");
    if (terminal.type !== "terminal") throw new Error("expected terminal");
    reportRepositorySpend(req.execution, terminal.result, req.workloadId);
    const ledgerKey = terminal.result.providerRunId ?? req.workloadId;
    const row = openDb()
      .prepare(
        `SELECT model_id, input, output, cache_read, cost_known, cost_basis, cost_usd, pricing_version
         FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
      )
      .get(ledgerKey) as Record<string, unknown> | undefined;
    return { terminal, row };
  };

  // 1. Returned modelVersion differs from requested model (with `models/` prefix): prices at returned model rate.
  const flash = await runScenario({
    workloadId: "wl-mv-flash",
    responseId: "mv-flash-final",
    modelVersion: "models/gemini-2.5-flash",
  });
  assert.equal(flash.terminal.result.status, "completed");
  assert.equal(flash.terminal.result.actualModel, "gemini-2.5-flash");
  assert.equal(flash.terminal.result.billing, "api");
  assert.ok(flash.row);
  assert.equal(flash.row.model_id, "gemini-2.5-flash");
  assert.equal(flash.row.cost_known, 1);
  assert.equal(flash.row.cost_basis, "api-equivalent");
  assert.equal(flash.row.pricing_version, GEMINI_PRICE_VERSION);
  const expectedFlashCost = estimateGeminiCostUsd("gemini-2.5-flash", { input: 24_000, cacheRead: 6_000, output: 3_600 })!;
  const expectedProCost = estimateGeminiCostUsd("gemini-2.5-pro", { input: 24_000, cacheRead: 6_000, output: 3_600 })!;
  assert.ok(Math.abs(Number(flash.row.cost_usd) - expectedFlashCost) < 1e-9);
  assert.notEqual(Number(flash.row.cost_usd), expectedProCost);

  // 2. Returned modelVersion is unverified in the price table: preserved verbatim and recorded unpriced (never guessed).
  const unverified = await runScenario({
    workloadId: "wl-mv-unverified",
    responseId: "mv-unverified-final",
    modelVersion: "gemini-2.5-pro-exp-2099",
  });
  assert.equal(unverified.terminal.result.status, "completed");
  assert.equal(unverified.terminal.result.actualModel, "gemini-2.5-pro-exp-2099");
  assert.ok(unverified.row);
  assert.equal(unverified.row.model_id, "gemini-2.5-pro-exp-2099");
  assert.equal(unverified.row.cost_known, 0);
  assert.equal(unverified.row.cost_basis, "unpriced");
  assert.equal(unverified.row.cost_usd, 0);

  // 3. Failed multi-turn run attributes spend to Turn 1's returned modelVersion.
  const failedFlash = await runScenario({
    workloadId: "wl-mv-failed-flash",
    responseId: "mv-failed-flash",
    modelVersion: "gemini-2.5-flash",
    failOnTurn2: true,
  });
  assert.equal(failedFlash.terminal.result.status, "failed");
  assert.equal(failedFlash.terminal.result.actualModel, "gemini-2.5-flash");
  assert.equal(failedFlash.terminal.result.billing, "api");
  assert.ok(failedFlash.row);
  assert.equal(failedFlash.row.model_id, "gemini-2.5-flash");
  assert.equal(failedFlash.row.cost_known, 1);
  const expectedSingleTurnFlash = estimateGeminiCostUsd("gemini-2.5-flash", { input: 8_000, cacheRead: 2_000, output: 1_200 })!;
  assert.ok(Math.abs(Number(failedFlash.row.cost_usd) - expectedSingleTurnFlash) < 1e-9);

  // 4. Omitted modelVersion falls back to the requested model identifier.
  const fallback = await runScenario({
    workloadId: "wl-mv-fallback",
    responseId: "mv-fallback-final",
  });
  assert.equal(fallback.terminal.result.status, "completed");
  assert.equal(fallback.terminal.result.actualModel, "gemini-2.5-pro");
  assert.ok(fallback.row);
  assert.equal(fallback.row.model_id, "gemini-2.5-pro");
  assert.equal(fallback.row.cost_known, 1);
  assert.ok(Math.abs(Number(fallback.row.cost_usd) - expectedProCost) < 1e-9);

  // 5. Inconsistent modelVersion across turns (omitted on Turn 1 -> different model on Turn 2,
  // or different model on Turn 1 -> omitted on Turn 2) marks billing "unknown" so tokens are
  // preserved without pricing earlier turns at a conflicting model's rate.
  for (const conflict of [
    {
      name: "omitted modelVersion on Turn 1 then gemini-2.5-flash on Turn 2+",
      workloadId: "wl-mv-conflict-omit-first",
      responseId: "mv-conflict-omit-first",
      turnModels: [undefined, "gemini-2.5-flash", "gemini-2.5-flash"] as const,
    },
    {
      name: "gemini-2.5-flash on Turn 1 then omitted modelVersion on Turn 2+",
      workloadId: "wl-mv-conflict-return-first",
      responseId: "mv-conflict-return-first",
      turnModels: ["gemini-2.5-flash", undefined, undefined] as const,
    },
  ]) {
    let cTurn = 0;
    const conflictExec = createSdkTestExecutor({
      fixture,
      deps: {
        createClient: () => ({
          models: {
            generateContent: async (): Promise<GeminiSdkGenerateResponse> => {
              const mv = conflict.turnModels[cTurn];
              cTurn++;
              const mvField = mv !== undefined ? { modelVersion: mv } : {};
              if (cTurn === 1) {
                return {
                  responseId: `${conflict.responseId}-1`,
                  ...mvField,
                  functionCalls: [{ id: "c1", name: "glob", args: {} }],
                  usageMetadata: usage,
                };
              }
              if (cTurn === 2) {
                return { responseId: `${conflict.responseId}-2`, ...mvField, text: "Done.", usageMetadata: usage };
              }
              return { responseId: conflict.responseId, ...mvField, text: verdictText, usageMetadata: usage };
            },
          },
        }),
      },
    });
    const conflictReq = createInspectorRequest({
      workloadId: conflict.workloadId,
      execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
    });
    const conflictEvents: PersonaWorkloadEvent[] = [];
    for await (const event of conflictExec.dispatch(conflictReq, AbortSignal.timeout(20_000))) {
      conflictEvents.push(event);
    }
    const conflictTerminal = conflictEvents.at(-1)!;
    assert.equal(conflictTerminal.type, "terminal", conflict.name);
    if (conflictTerminal.type !== "terminal") throw new Error("expected terminal");
    assert.equal(conflictTerminal.result.status, "completed", conflict.name);
    assert.equal(conflictTerminal.result.billing, "unknown", `${conflict.name}: conflicting turns must not bill as api`);
    assert.deepEqual(
      conflictTerminal.result.usage,
      {
        input_tokens: 24_000,
        output_tokens: 3_600,
        reasoning_output_tokens: 600,
        cache_read_input_tokens: 6_000,
        cache_creation_input_tokens: 0,
      },
      conflict.name,
    );
    reportRepositorySpend(conflictReq.execution, conflictTerminal.result, conflictReq.workloadId);
    const conflictRow = openDb()
      .prepare(`SELECT input, output, cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
      .get(conflict.responseId) as Record<string, unknown> | undefined;
    assert.ok(conflictRow, `${conflict.name}: known tokens must remain recorded`);
    assert.equal(conflictRow.input, 24_000, conflict.name);
    assert.equal(conflictRow.output, 3_600, conflict.name);
    assert.equal(conflictRow.cost_known, 0, conflict.name);
    assert.equal(conflictRow.cost_basis, "unpriced", conflict.name);
    assert.equal(conflictRow.cost_usd, 0, conflict.name);
  }
});

test("abnormal candidate termination or empty Stage 1 content fails before finalization and preserves accumulated usage", async (t) => {
  const fixture = createGitFixture(t);

  const stage1AbortScenarios = [
    {
      name: "SAFETY finishReason with empty content after a real repository query",
      workloadId: "wl-abnormal-safety",
      turn2: {
        responseId: "abn-safety-2",
        candidates: [{ finishReason: "SAFETY" }],
        usageMetadata: { promptTokenCount: 700, cachedContentTokenCount: 100, candidatesTokenCount: 0, thoughtsTokenCount: 20 },
      } satisfies GeminiSdkGenerateResponse,
      expectedDiagnostic: /SAFETY/,
    },
    {
      name: "MALFORMED_FUNCTION_CALL finishReason with no function calls",
      workloadId: "wl-abnormal-malformed-fc",
      turn2: {
        responseId: "abn-mfc-2",
        candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }],
        usageMetadata: { promptTokenCount: 700, cachedContentTokenCount: 100, candidatesTokenCount: 0, thoughtsTokenCount: 20 },
      } satisfies GeminiSdkGenerateResponse,
      expectedDiagnostic: /MALFORMED_FUNCTION_CALL/,
    },
    {
      name: "STOP finishReason with empty candidate content must not fabricate inspection completion",
      workloadId: "wl-abnormal-empty-stop",
      turn2: {
        responseId: "abn-empty-2",
        candidates: [{ finishReason: "STOP", content: { role: "model", parts: [] } }],
        usageMetadata: { promptTokenCount: 700, cachedContentTokenCount: 100, candidatesTokenCount: 0, thoughtsTokenCount: 20 },
      } satisfies GeminiSdkGenerateResponse,
      expectedDiagnostic: /empty response/i,
    },
  ] as const;

  for (const scenario of stage1AbortScenarios) {
    let generateCalls = 0;
    let leaseReleased = false;
    const exec = createSdkTestExecutor({
      fixture,
      onRelease: () => {
        leaseReleased = true;
      },
      deps: {
        createClient: () => ({
          models: {
            generateContent: async (): Promise<GeminiSdkGenerateResponse> => {
              generateCalls++;
              if (generateCalls === 1) {
                return {
                  responseId: `${scenario.workloadId}-1`,
                  functionCalls: [{ id: "q1", name: "read", args: { path: "file.txt", start: 0, length: 5 } }],
                  usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 10 },
                };
              }
              if (generateCalls === 2) {
                return scenario.turn2;
              }
              throw new Error("Stage 2 finalization must never run after abnormal Stage 1 termination");
            },
          },
        }),
      },
    });

    const req = createInspectorRequest({
      workloadId: scenario.workloadId,
      execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
    });
    const events: PersonaWorkloadEvent[] = [];
    for await (const event of exec.dispatch(req, AbortSignal.timeout(20_000))) {
      events.push(event);
    }

    assert.equal(generateCalls, 2, `${scenario.name}: must reject before Stage 2 finalization`);
    assert.equal(leaseReleased, true, `${scenario.name}: lease must be released`);
    assert.equal(events.filter((e) => e.type === "repository_query").length, 1, `${scenario.name}: Turn 1 query ran`);
    const terminal = events.at(-1)!;
    assert.equal(terminal.type, "terminal", scenario.name);
    if (terminal.type !== "terminal") throw new Error("expected terminal");
    assert.equal(terminal.result.status, "failed", scenario.name);
    assert.equal(terminal.result.code, "provider_unavailable", scenario.name);
    assert.equal(terminal.result.providerFailure, undefined, `${scenario.name}: non-retryable failure`);
    assert.match(terminal.result.diagnostic ?? "", scenario.expectedDiagnostic, scenario.name);
    assert.equal(terminal.result.billing, "api", scenario.name);
    assert.deepEqual(
      terminal.result.usage,
      {
        input_tokens: 1000,
        output_tokens: 70,
        reasoning_output_tokens: 30,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 0,
      },
      scenario.name,
    );

    reportRepositorySpend(req.execution, terminal.result, req.workloadId);
    const spendRow = openDb()
      .prepare(`SELECT input, output, reasoning_output, cache_read, cost_known, cost_basis FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
      .get(req.workloadId) as Record<string, unknown> | undefined;
    assert.ok(spendRow, `${scenario.name}: accumulated spend must be recorded`);
    assert.equal(spendRow.input, 1000, scenario.name);
    assert.equal(spendRow.output, 70, scenario.name);
    assert.equal(spendRow.reasoning_output, 30, scenario.name);
    assert.equal(spendRow.cache_read, 200, scenario.name);
    assert.equal(spendRow.cost_known, 1, scenario.name);
    assert.equal(spendRow.cost_basis, "api-equivalent", scenario.name);
  }

  // Stage 2 abnormal finishReason (RECITATION) also fails non-retryably with accumulated usage preserved.
  let stage2Calls = 0;
  const stage2RecitationExec = createSdkTestExecutor({
    fixture,
    deps: {
      createClient: () => ({
        models: {
          generateContent: async (): Promise<GeminiSdkGenerateResponse> => {
            stage2Calls++;
            if (stage2Calls === 1) {
              return {
                responseId: "recit-1",
                text: "Inspection done.",
                usageMetadata: { promptTokenCount: 400, cachedContentTokenCount: 0, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
              };
            }
            return {
              responseId: "recit-2",
              candidates: [{ finishReason: "RECITATION" }],
              usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
            };
          },
        },
      }),
    },
  });
  const recitReq = createInspectorRequest({
    workloadId: "wl-abnormal-stage2-recitation",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
  });
  const recitEvents: PersonaWorkloadEvent[] = [];
  for await (const event of stage2RecitationExec.dispatch(recitReq, AbortSignal.timeout(20_000))) {
    recitEvents.push(event);
  }
  const recitTerminal = recitEvents.at(-1)!;
  assert.equal(recitTerminal.type, "terminal");
  if (recitTerminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(recitTerminal.result.status, "failed");
  assert.equal(recitTerminal.result.code, "provider_unavailable");
  assert.equal(recitTerminal.result.providerFailure, undefined);
  assert.match(recitTerminal.result.diagnostic ?? "", /RECITATION/);
  assert.equal(recitTerminal.result.billing, "api");
  assert.deepEqual(recitTerminal.result.usage, {
    input_tokens: 800,
    output_tokens: 40,
    reasoning_output_tokens: 10,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 0,
  });
});

test("bundled dist/repository-mcp/provider.mjs completes an ordinary Gemini SDK review via LocalRepositoryWorkloadOwnership, seals audit, and releases lease", async (t) => {
  const fixture = createGitFixture(t);
  let step = 0;
  let observedApiKey: string | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      contents?: unknown[];
      generationConfig?: { responseJsonSchema?: unknown };
    };
    observedApiKey = typeof req.headers["x-goog-api-key"] === "string" ? req.headers["x-goog-api-key"] : undefined;
    step++;
    const isStage2 = Boolean(body.generationConfig?.responseJsonSchema);
    let parts: unknown[];
    if (!isStage2 && Array.isArray(body.contents) && body.contents.length === 1) {
      parts = [{ functionCall: { name: "read", args: { path: "file.txt", start: 0, length: 5 } } }];
    } else if (!isStage2) {
      parts = [{ text: "Inspected file.txt through bundled worker." }];
    } else {
      parts = [
        {
          text: JSON.stringify({
            result: {
              kind: "inspector_verdict",
              verdict: { summary: "Bundled provider worker review passed.", findings: [], resolved: [] },
            },
          }),
        },
      ];
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        responseId: `bundled-worker-${step}`,
        modelVersion: "models/gemini-2.5-pro",
        candidates: [{ finishReason: "STOP", content: { role: "model", parts } }],
        usageMetadata: {
          promptTokenCount: 200,
          cachedContentTokenCount: 40,
          candidatesTokenCount: 30,
          thoughtsTokenCount: 10,
        },
      }),
    );
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `http://127.0.0.1:${address.port}`;

  const store = seed("bundled-worker-ok", fixture.repo);
  const attemptId = store.insertAttempt({
    id: "att-bundled-worker-ok",
    submissionId: "submission-bundled-worker-ok",
    nodeId: "inspect",
    attempt: 1,
    state: "running",
    persona: null,
    inputFingerprint: "fp-bundled-worker-ok",
    now: Date.now(),
  }).id;
  const req = createInspectorRequest({
    workloadId: "wl-bundled-worker-ok",
    attemptId,
    submissionId: "submission-bundled-worker-ok",
    idempotencyKey: "idem-bundled-worker-ok",
    accounting: {
      callId: "wl-bundled-worker-ok",
      runId: "run-bundled-worker-ok",
      purpose: "inspector_review",
      attempt: 1,
    },
    execution: { provider: "gemini", model: "gemini-2.5-pro", effort: "low", transport: "sdk" },
  });
  store.insertLlmCall({
    id: req.workloadId,
    runId: req.accounting.runId,
    submissionId: req.submissionId,
    nodeAttemptId: attemptId,
    purpose: "inspector_review",
    runner: "gemini",
    model: "gemini-2.5-pro",
    attempt: 1,
    state: "running",
    startedAt: Date.now(),
    finishedAt: null,
    durationMs: null,
    inputBytes: 100,
    outputBytes: 0,
    costUsd: null,
    errorCode: null,
  });
  store.startRepositoryWorkload(req, true);
  openDb()
    .prepare(`UPDATE workflow_repository_local_owners SET lease_id = ?, lease_nonce = ? WHERE workload_id = ?`)
    .run("lease-bundled-worker-ok", "nonce-bundled-worker-ok", req.workloadId);

  const ownership = new LocalRepositoryWorkloadOwnership(store, (id) => id === req.workloadId);
  let leaseReleased = false;
  const executor = createSdkTestExecutor({
    fixture,
    onRelease: () => {
      leaseReleased = true;
    },
    providerEnvironment: async () => ({
      GEMINI_API_KEY: "fixture-bundled-worker-key",
    }),
    provider: (launch) =>
      ownership.runProvider(
        {
          ...launch,
          env: {
            ...launch.env,
            GOOGLE_GEMINI_BASE_URL: endpoint,
          },
        },
        { command: process.execPath, env: {} },
        realProviderBundle,
      ),
  });

  const events: PersonaWorkloadEvent[] = [];
  for await (const event of executor.dispatch(req, AbortSignal.timeout(30_000))) {
    events.push(event);
  }

  const terminal = events.at(-1)!;
  assert.equal(terminal.type, "terminal");
  if (terminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(terminal.result.status, "completed", JSON.stringify(terminal));
  assert.equal(step, 3, "bundled worker must run Stage 1 tool call, Stage 1 completion, and Stage 2 finalization");
  assert.equal(observedApiKey, "fixture-bundled-worker-key");
  assert.equal(leaseReleased, true, "bundled worker review must release its repository lease");
  assert.equal(
    events.filter((e) => e.type === "repository_query").length,
    1,
    "bundled worker must execute real read query through repository-mcp and seal audit.jsonl",
  );
  assert.equal(terminal.result.actualModel, "gemini-2.5-pro");
  assert.equal(terminal.result.billing, "api");
  assert.equal(terminal.result.providerRunId, "bundled-worker-3");
  assert.deepEqual(terminal.result.result, {
    kind: "inspector_verdict",
    verdict: { summary: "Bundled provider worker review passed.", findings: [], resolved: [] },
  });
  assert.deepEqual(terminal.result.usage, {
    input_tokens: 480,
    output_tokens: 120,
    reasoning_output_tokens: 30,
    cache_read_input_tokens: 120,
    cache_creation_input_tokens: 0,
  });

  reportRepositorySpend(req.execution, terminal.result, req.workloadId);
  const spendRow = openDb()
    .prepare(
      `SELECT agent, model_id, input, output, reasoning_output, cache_read, cost_known, cost_basis, cost_usd
       FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`,
    )
    .get("bundled-worker-3") as Record<string, unknown> | undefined;
  assert.ok(spendRow, "bundled worker review spend must be recorded in usage_ledger");
  assert.equal(spendRow.agent, "gemini");
  assert.equal(spendRow.model_id, "gemini-2.5-pro");
  assert.equal(spendRow.input, 480);
  assert.equal(spendRow.output, 120);
  assert.equal(spendRow.reasoning_output, 30);
  assert.equal(spendRow.cache_read, 120);
  assert.equal(spendRow.cost_known, 1);
  assert.equal(spendRow.cost_basis, "api-equivalent");
  assert.ok(Number(spendRow.cost_usd) > 0);
});

test("default @google/genai Vertex client classifies missing and invalid ADC files as authentication failures and updates daemon readiness", async (t) => {
  const fixture = createGitFixture(t);
  const adcDir = tempDir("mission-gemini-adc-errors-");
  const missingAdc = join(adcDir, "missing-adc.json");
  const badJsonAdc = join(adcDir, "bad-json-adc.json");
  const emptyObjAdc = join(adcDir, "empty-obj-adc.json");
  writeFileSync(badJsonAdc, "{not-valid-json");
  writeFileSync(emptyObjAdc, "{}");
  const priorAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  t.after(() => {
    if (priorAdc === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    else process.env.GOOGLE_APPLICATION_CREDENTIALS = priorAdc;
    rmSync(adcDir, { recursive: true, force: true });
  });

  for (const scenario of [
    { name: "missing ADC file", adcPath: missingAdc },
    { name: "corrupt JSON ADC file", adcPath: badJsonAdc },
    { name: "incomplete ADC JSON missing client_email", adcPath: emptyObjAdc },
  ]) {
    clearGeminiAuthState();
    process.env.GOOGLE_APPLICATION_CREDENTIALS = scenario.adcPath;
    const vertexEnv = {
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      GOOGLE_CLOUD_PROJECT: "fixture-adc-project",
      GOOGLE_CLOUD_LOCATION: "us-central1",
      GOOGLE_APPLICATION_CREDENTIALS: scenario.adcPath,
    };

    // Direct default-client call classifies status-less ADC failure as ProviderFailure("authentication").
    await assert.rejects(
      runGeminiSdkRepositoryWorkload(
        {
          request: createInspectorRequest(),
          binary: "",
          cwd: home,
          env: vertexEnv,
          mcp: { command: process.execPath, args: [], env: {} },
          signal: AbortSignal.timeout(10_000),
        },
        {
          createMcpClient: () => ({
            listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
            callTool: async () => ({ content: [] }),
            close: async () => {},
          }),
        },
      ),
      (error: unknown) => {
        assert.ok(error instanceof ProviderFailure, `${scenario.name}: expected ProviderFailure`);
        assert.equal(error.kind, "authentication", scenario.name);
        return true;
      },
    );

    // End-to-end through LocalPersonaWorkloadExecutor: daemon classifies provider_authentication_required
    // and latches advisory SDK auth failure (`authState: "missing", blocksExecution: false`).
    const executor = createSdkTestExecutor({
      fixture,
      providerEnvironment: (provider, privateHome, review) =>
        repositoryProviderEnvironment(provider, privateHome, review, {
          env: vertexEnv,
          readClaudeLogin: async () => null,
          readCodexLogin: async () => "",
        }),
      deps: {
        createMcpClient: () => ({
          listTools: async () => ({ tools: REPOSITORY_OPERATION_IDS.map((name) => ({ name })) }),
          callTool: async () => ({ content: [] }),
          close: async () => {},
        }),
      },
    });
    const events: PersonaWorkloadEvent[] = [];
    for await (const event of executor.dispatch(createInspectorRequest(), AbortSignal.timeout(15_000))) {
      events.push(event);
    }
    const terminal = events.at(-1)!;
    assert.equal(terminal.type, "terminal", scenario.name);
    if (terminal.type !== "terminal") throw new Error("expected terminal");
    assert.equal(terminal.result.status, "failed", scenario.name);
    assert.equal(terminal.result.code, "provider_authentication_required", scenario.name);
    assert.equal(terminal.result.providerFailure, "authentication", scenario.name);

    const cap = await resolveLocalInspectorCapability({
      execution: {
        runner: { id: "gemini", source: "config", unknown: null },
        model: { id: "gemini-2.5-pro", source: "config", unsupported: null },
        effort: undefined,
      },
      transport: "sdk",
      active: true,
      env: vertexEnv,
    });
    assert.equal(cap.status, "unavailable", scenario.name);
    assert.equal(cap.authState, "missing", scenario.name);
    assert.equal(cap.blocksExecution, false, scenario.name);
  }
});

test("multi-turn Gemini Pro reviews preserve per-request 200k pricing tiers across standard-only, mixed-tier, and failed runs", async (t) => {
  const fixture = createGitFixture(t);
  const verdictText = JSON.stringify({
    result: {
      kind: "inspector_verdict",
      verdict: { summary: "Reviewed large multi-turn context.", findings: [], resolved: [] },
    },
  });

  // 1. Three turns x 100k prompt tokens each = 300k total (>200k aggregated, but every turn <=200k).
  // Must be priced at 1x standard tier ($1.25/M in, $0.125/M cached, $10/M out), NOT 2x/1.5x long tier.
  const stdReq = createInspectorRequest({
    workloadId: "wl-tier-3x100k",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
  });
  let stdTurn = 0;
  const stdExec = createSdkTestExecutor({
    fixture,
    deps: {
      createClient: () => ({
        models: {
          generateContent: async (): Promise<GeminiSdkGenerateResponse> => {
            stdTurn++;
            const usageMetadata = {
              promptTokenCount: 100_000,
              cachedContentTokenCount: 20_000,
              candidatesTokenCount: 800,
              thoughtsTokenCount: 200,
            };
            if (stdTurn === 1) {
              return { responseId: "tier-std-1", functionCalls: [{ id: "c1", name: "glob", args: {} }], usageMetadata };
            }
            if (stdTurn === 2) {
              return { responseId: "tier-std-2", text: "Done.", usageMetadata };
            }
            return { responseId: "tier-std-3", text: verdictText, usageMetadata };
          },
        },
      }),
    },
  });
  const stdEvents: PersonaWorkloadEvent[] = [];
  for await (const event of stdExec.dispatch(stdReq, AbortSignal.timeout(20_000))) {
    stdEvents.push(event);
  }
  const stdTerminal = stdEvents.at(-1)!;
  assert.equal(stdTerminal.type, "terminal");
  if (stdTerminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(stdTerminal.result.status, "completed");
  assert.equal(stdTerminal.result.usage.input_tokens, 240_000);
  assert.equal(stdTerminal.result.usage.cache_read_input_tokens, 60_000);
  assert.equal(stdTerminal.result.usage.output_tokens, 3_000);
  assert.equal(stdTerminal.result.usage.long_context_input_tokens, 0);
  assert.equal(stdTerminal.result.usage.long_context_output_tokens, 0);

  reportRepositorySpend(stdReq.execution, stdTerminal.result, stdReq.workloadId);
  const stdRow = openDb()
    .prepare(`SELECT input, output, cache_read, cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get("tier-std-3") as Record<string, unknown> | undefined;
  assert.ok(stdRow);
  assert.equal(stdRow.cost_known, 1);
  assert.equal(stdRow.cost_basis, "api-equivalent");
  const expectedStdCost = (240_000 * 1.25 + 60_000 * 0.125 + 3_000 * 10) / 1_000_000;
  const naiveAggregatedCost = estimateGeminiCostUsd("gemini-2.5-pro", { input: 240_000, cacheRead: 60_000, output: 3_000 })!;
  assert.ok(Math.abs(Number(stdRow.cost_usd) - expectedStdCost) < 1e-9, `expected ${expectedStdCost}, got ${stdRow.cost_usd}`);
  assert.ok(Number(stdRow.cost_usd) < naiveAggregatedCost, "3x100k must not be overcharged at 2x long-context rate");

  // 2. Mixed tiers: Turn 1 = 100k (standard 1x), Turn 2 = 250k (long 2x/1.5x), Stage 2 = 120k (standard 1x).
  const mixReq = createInspectorRequest({
    workloadId: "wl-tier-mixed",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
  });
  let mixTurn = 0;
  const mixExec = createSdkTestExecutor({
    fixture,
    deps: {
      createClient: () => ({
        models: {
          generateContent: async (): Promise<GeminiSdkGenerateResponse> => {
            mixTurn++;
            if (mixTurn === 1) {
              return {
                responseId: "tier-mix-1",
                functionCalls: [{ id: "c1", name: "glob", args: {} }],
                usageMetadata: { promptTokenCount: 100_000, cachedContentTokenCount: 0, candidatesTokenCount: 1_000, thoughtsTokenCount: 0 },
              };
            }
            if (mixTurn === 2) {
              return {
                responseId: "tier-mix-2",
                text: "Done.",
                usageMetadata: { promptTokenCount: 250_000, cachedContentTokenCount: 50_000, candidatesTokenCount: 2_000, thoughtsTokenCount: 0 },
              };
            }
            return {
              responseId: "tier-mix-3",
              text: verdictText,
              usageMetadata: { promptTokenCount: 120_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 500, thoughtsTokenCount: 0 },
            };
          },
        },
      }),
    },
  });
  const mixEvents: PersonaWorkloadEvent[] = [];
  for await (const event of mixExec.dispatch(mixReq, AbortSignal.timeout(20_000))) {
    mixEvents.push(event);
  }
  const mixTerminal = mixEvents.at(-1)!;
  assert.equal(mixTerminal.type, "terminal");
  if (mixTerminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(mixTerminal.result.status, "completed");
  assert.equal(mixTerminal.result.usage.long_context_input_tokens, 200_000);
  assert.equal(mixTerminal.result.usage.long_context_cache_read_input_tokens, 50_000);
  assert.equal(mixTerminal.result.usage.long_context_output_tokens, 2_000);

  reportRepositorySpend(mixReq.execution, mixTerminal.result, mixReq.workloadId);
  const mixRow = openDb()
    .prepare(`SELECT cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get("tier-mix-3") as Record<string, unknown> | undefined;
  assert.ok(mixRow);
  const expectedMixCost =
    // Standard turns (100k + 100k uncached input, 20k cached, 1.5k output) at 1x:
    (200_000 * 1.25 + 20_000 * 0.125 + 1_500 * 10) / 1_000_000 +
    // Long-context turn (200k uncached input, 50k cached, 2k output) at 2x input / 1.5x output:
    (200_000 * 2.5 + 50_000 * 0.25 + 2_000 * 15) / 1_000_000;
  assert.ok(Math.abs(Number(mixRow.cost_usd) - expectedMixCost) < 1e-9, `expected ${expectedMixCost}, got ${mixRow.cost_usd}`);

  // 3. Failed multi-turn after 3 x 100k standard turns (Turn 4 HTTP 400): preserves standard-tier pricing on failure telemetry.
  const failTierReq = createInspectorRequest({
    workloadId: "wl-tier-fail-3x100k",
    execution: { provider: "gemini", model: "gemini-2.5-pro", transport: "sdk" },
  });
  let failTurn = 0;
  const failTierExec = createSdkTestExecutor({
    fixture,
    deps: {
      createClient: () => ({
        models: {
          generateContent: async (): Promise<GeminiSdkGenerateResponse> => {
            failTurn++;
            const usageMetadata = { promptTokenCount: 100_000, cachedContentTokenCount: 0, candidatesTokenCount: 1_000, thoughtsTokenCount: 0 };
            if (failTurn <= 2) {
              return { responseId: `tf-${failTurn}`, functionCalls: [{ id: `c${failTurn}`, name: "glob", args: {} }], usageMetadata };
            }
            if (failTurn === 3) {
              return { responseId: "tf-3", text: "Done.", usageMetadata };
            }
            throw new ApiError(400, "Invalid argument on Stage 2.");
          },
        },
      }),
    },
  });
  const failTierEvents: PersonaWorkloadEvent[] = [];
  for await (const event of failTierExec.dispatch(failTierReq, AbortSignal.timeout(20_000))) {
    failTierEvents.push(event);
  }
  const failTierTerminal = failTierEvents.at(-1)!;
  assert.equal(failTierTerminal.type, "terminal");
  if (failTierTerminal.type !== "terminal") throw new Error("expected terminal");
  assert.equal(failTierTerminal.result.status, "failed");
  assert.equal(failTierTerminal.result.billing, "api");
  assert.equal(failTierTerminal.result.usage?.long_context_input_tokens, 0);
  reportRepositorySpend(failTierReq.execution, failTierTerminal.result, failTierReq.workloadId);
  const failTierRow = openDb()
    .prepare(`SELECT cost_known, cost_basis, cost_usd FROM usage_ledger WHERE note_key = 'inspector:review' AND window_end_ns = ?`)
    .get(failTierReq.workloadId) as Record<string, unknown> | undefined;
  assert.ok(failTierRow);
  const expectedFailStdCost = (300_000 * 1.25 + 3_000 * 10) / 1_000_000;
  assert.ok(Math.abs(Number(failTierRow.cost_usd) - expectedFailStdCost) < 1e-9);
});
