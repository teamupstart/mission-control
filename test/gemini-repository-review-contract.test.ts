import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import {
  geminiSdkThinkingConfig,
  resolveHeadlessVerdict,
  resolveProbeExitCode,
  runAgyHandshakeAndTeardown,
  runAgyLivePermissionExchange,
  sanitizeGeminiJsonSchema,
  verifyAuditSeal,
  verifySdkMcpClient,
} from "../scripts/probe-gemini-repository-review.mjs";
import { AgyVersionError } from "../src/server/agy/version.ts";
import {
  ACP_METHODS,
  ACP_PROTOCOL_VERSION,
  type AcpInitializeResponse,
  type AcpNewSessionResponse,
  type AcpPromptResponse,
  type AcpRequestPermissionParams,
  type AcpSessionNotification,
  type AcpSessionUpdate,
} from "../src/server/harness/gemini/acp-protocol.ts";
import { agyBilling, normalizeAgyPromptUsage } from "../src/server/harness/gemini/pricing.ts";
import { agyMcpCall } from "../src/server/harness/gemini/sdk.ts";
import { providerJsonSchema } from "../src/server/llm/json-schema.ts";
import { INSPECTOR_UNIT_REPLY_BYTES } from "../src/shared/inspector-review.ts";
import {
  INSPECTOR_UNIT_CAPABILITY,
  InspectorUnitProviderResultSchema,
  InspectorWorkloadProviderResultSchema,
  REPOSITORY_HISTORY_POLICY_V1,
  REPOSITORY_OPERATION_IDS,
  RepositoryOperationSchemas,
  repositoryReadSchema,
} from "../src/shared/repository-access.ts";
import { assertStrictJsonSchema } from "./helpers/strict-json-schema.ts";
import { tempDir } from "./temp-root.mjs";

// Offline contract tests for Phase 1 of Gemini as a Local Inspector runner.
// Pins the redacted fixtures in `test/fixtures/gemini-repository-review/` against
// `docs/plans/gemini-local-inspector-runner/spike-findings.md`, the shared repository
// schemas, and the shipped ACP/pricing helpers without spending any model tokens.

const FIXTURE_DIR = join(import.meta.dirname, "fixtures/gemini-repository-review");
const SDK_FIXTURE_PATH = join(FIXTURE_DIR, "sdk-function-declarations-and-schema.json");
const HANDSHAKE_FIXTURE_PATH = join(FIXTURE_DIR, "agy-acp-handshake-teardown.jsonl");
const LIVE_FIXTURE_PATH = join(FIXTURE_DIR, "agy-acp-live-permission-exchange.jsonl");
const FINDINGS_PATH = join(
  import.meta.dirname,
  "../docs/plans/gemini-local-inspector-runner/spike-findings.md",
);

type ReleaseVerdict = "PASS" | "DEGRADED_WITH_FALLBACK" | "BLOCKED";
type Frame = Record<string, unknown>;

interface ProbeRecord {
  step: string;
  proc?: string;
  dir: "out" | "in" | "stderr" | "cli" | "file" | "check";
  frame: Frame;
}

interface SdkFixture {
  recordedAt: string;
  packageVersions: {
    "@google/genai": string;
    "@modelcontextprotocol/sdk": string;
  };
  sdkVerdict: ReleaseVerdict;
  esbuildDryRun: {
    ok: boolean;
    importStrategy: string;
    staticImportOrderHazardNoted: boolean;
    buildMs: number;
    bundleBytes: number;
    importLatencyMs: number;
    verifiedExports: {
      hasGoogleGenAI: boolean;
      hasThinkingLevel: boolean;
      hasMcpClient: boolean;
      hasStdioTransport: boolean;
      existingProviders: string[];
      operationCount: number;
    };
  };
  mcpClientInventory: {
    toolNames: string[];
    readOk: boolean;
    deniedPathCode: string | null;
    auditSealVerified: boolean;
    auditLineCount: number;
    synthesisReadSupportsBaseLayer: boolean;
    synthesisReadSanitizedKeywords: string[];
  };
  schemas: {
    inspectorWorkload: {
      rawKeywords: string[];
      sanitizedKeywords: string[];
      sanitized: Frame;
    };
    inspectorUnit: {
      rawKeywords: string[];
      sanitizedKeywords: string[];
      sanitized: Frame;
    };
    toolDeclarations: {
      rawKeywordsByTool: Record<string, string[]>;
      sanitizedKeywordsByTool: Record<string, string[]>;
      sanitized: Array<{ name: string; description: string; parametersJsonSchema: Frame }>;
      synthesisRead: Frame;
    };
  };
  wireCaptures: {
    toolsOnlyRequestPath: string;
    toolsOnlyFunctionCount: number;
    toolsRawPreservesParametersJsonSchema: boolean;
    workloadRawWirePreservesDollarSchema: boolean;
    workloadSanitizedWireOmitsDollarSchema: boolean;
    unitSanitizedWireOmitsDollarSchema: boolean;
    combinedWireCarriesBothToolsAndResponseJsonSchema: boolean;
    combinedWireBody: Frame;
    thinkingConfigMatrix: Array<{
      model: string;
      effort: string;
      sentConfig: Frame;
      wireThinkingConfig: Frame;
      requestPath: string;
    }>;
  };
  liveCombinedCheck: {
    status: string;
    reason?: string;
    modelsTested: unknown[];
  };
}

const FORBIDDEN_GEMINI_SCHEMA_KEYWORDS = new Set([
  "$schema",
  "$ref",
  "$defs",
  "definitions",
  "patternProperties",
  "dependentSchemas",
  "not",
  "if",
  "then",
  "else",
  "propertyNames",
  "exclusiveMinimum",
]);

function isObj(value: unknown): value is Frame {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Predicate verifying a sanitized JSON Schema is compatible with `@google/genai`'s
 * `responseJsonSchema` / `parametersJsonSchema` contract.
 */
function assertGeminiCompatibleSchema(schema: unknown, label: string, path = "#"): void {
  assert.ok(isObj(schema), `${label} at ${path}: schema must be an object`);
  for (const [key, value] of Object.entries(schema)) {
    assert.ok(
      !FORBIDDEN_GEMINI_SCHEMA_KEYWORDS.has(key),
      `${label} at ${path}: forbidden or unnormalized Gemini schema keyword "${key}"`,
    );
    if (key === "properties" && isObj(value)) {
      for (const [propName, propSchema] of Object.entries(value)) {
        assertGeminiCompatibleSchema(propSchema, label, `${path}/properties/${propName}`);
      }
    } else if (key === "items") {
      if (Array.isArray(value)) {
        value.forEach((item, idx) =>
          assertGeminiCompatibleSchema(item, label, `${path}/items/${idx}`),
        );
      } else if (isObj(value)) {
        assertGeminiCompatibleSchema(value, label, `${path}/items`);
      }
    } else if ((key === "anyOf" || key === "oneOf" || key === "allOf") && Array.isArray(value)) {
      value.forEach((branch, idx) =>
        assertGeminiCompatibleSchema(branch, label, `${path}/${key}/${idx}`),
      );
    } else if (key === "additionalProperties" && isObj(value)) {
      assertGeminiCompatibleSchema(value, label, `${path}/additionalProperties`);
    }
  }
}

function parseReleaseVerdicts(markdown: string): { sdk: ReleaseVerdict; headless: ReleaseVerdict } {
  const sdkMatch = /\|\s*\*\*`sdk`\*\*[^|]*\|\s*\*\*`(PASS|DEGRADED_WITH_FALLBACK|BLOCKED)`\*\*\s*\|/.exec(markdown);
  const headlessMatch = /\|\s*\*\*`headless`\*\*[^|]*\|\s*\*\*`(PASS|DEGRADED_WITH_FALLBACK|BLOCKED)`\*\*\s*\|/.exec(markdown);
  assert.ok(sdkMatch?.[1], "spike-findings.md must declare a Per-Transport Release Gate verdict for sdk");
  assert.ok(headlessMatch?.[1], "spike-findings.md must declare a Per-Transport Release Gate verdict for headless");
  return {
    sdk: sdkMatch[1] as ReleaseVerdict,
    headless: headlessMatch[1] as ReleaseVerdict,
  };
}

function readJsonl(filePath: string): ProbeRecord[] {
  return readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ProbeRecord);
}

function replyOf<T>(records: readonly ProbeRecord[], step: string, method: string, proc: string): T {
  const out = records.find(
    (r) => r.step === step && r.proc === proc && r.dir === "out" && r.frame.method === method,
  );
  assert.ok(out, `fixture missing outgoing ${method} under ${step}`);
  const reply = records.find(
    (r) => r.proc === proc && r.dir === "in" && r.frame.id === out.frame.id && r.frame.method === undefined,
  );
  assert.ok(reply, `fixture missing reply to ${method} under ${step}`);
  return (reply.frame.result ?? { error: reply.frame.error }) as T;
}

const FINDINGS_RAW = readFileSync(FINDINGS_PATH, "utf8");
const VERDICTS = parseReleaseVerdicts(FINDINGS_RAW);

test("spike-findings.md declares valid release verdicts and follows repository prose rules", () => {
  assert.ok(["PASS", "DEGRADED_WITH_FALLBACK", "BLOCKED"].includes(VERDICTS.sdk));
  assert.ok(["PASS", "DEGRADED_WITH_FALLBACK", "BLOCKED"].includes(VERDICTS.headless));
  assert.ok(!FINDINGS_RAW.includes("\u2014"), "spike-findings.md must not contain em dashes");
});

test("committed fixtures hold no secrets, emails, home paths, or host-specific paths", () => {
  const home = homedir();
  const presentFixtures = [SDK_FIXTURE_PATH, HANDSHAKE_FIXTURE_PATH, LIVE_FIXTURE_PATH].filter((p) =>
    existsSync(p),
  );
  assert.ok(presentFixtures.includes(SDK_FIXTURE_PATH), "SDK fixture must always be present");

  for (const fixturePath of presentFixtures) {
    const raw = readFileSync(fixturePath, "utf8");
    assert.ok(!raw.includes(home), `${fixturePath}: operator home directory leaked`);
    assert.doesNotMatch(
      raw,
      /\/Users\/[A-Za-z]|\/home\/[a-z]|\/private\/var\/folders|\/var\/folders|\/opt\/homebrew/,
      `${fixturePath}: host-specific path leaked`,
    );
    assert.doesNotMatch(
      raw,
      /[\w.+-]+@[\w-]+\.(com|org|net|dev|io)\b/,
      `${fixturePath}: email leaked`,
    );
    assert.doesNotMatch(
      raw,
      /ya29\.|AIza[0-9A-Za-z_-]{20}|GOCSPX-|Bearer [\w.-]{10}|CANARY-OUTSIDE-SECRET/,
      `${fixturePath}: secret or canary leaked`,
    );
  }
});

test("sdk-function-declarations-and-schema.json is present, valid, and matches live rendered schemas", () => {
  assert.ok(existsSync(SDK_FIXTURE_PATH), "sdk-function-declarations-and-schema.json is always mandatory");
  const fixture = JSON.parse(readFileSync(SDK_FIXTURE_PATH, "utf8")) as SdkFixture;

  assert.equal(fixture.sdkVerdict, VERDICTS.sdk);
  assert.equal(fixture.esbuildDryRun.ok, true);
  assert.equal(fixture.esbuildDryRun.importStrategy, "lazy-dynamic-import");
  assert.equal(fixture.esbuildDryRun.verifiedExports.hasGoogleGenAI, true);
  assert.equal(fixture.esbuildDryRun.verifiedExports.hasThinkingLevel, true);
  assert.equal(fixture.esbuildDryRun.verifiedExports.hasMcpClient, true);
  assert.equal(fixture.esbuildDryRun.verifiedExports.hasStdioTransport, true);
  assert.equal(fixture.esbuildDryRun.verifiedExports.operationCount, REPOSITORY_OPERATION_IDS.length);

  assert.deepEqual(
    [...fixture.mcpClientInventory.toolNames].sort(),
    [...REPOSITORY_OPERATION_IDS].sort(),
  );
  assert.equal(fixture.mcpClientInventory.readOk, true);
  assert.equal(fixture.mcpClientInventory.deniedPathCode, "denied_path");
  assert.equal(fixture.mcpClientInventory.auditSealVerified, true);
  assert.equal(fixture.mcpClientInventory.synthesisReadSupportsBaseLayer, true);

  // Verify Gemini schema-compatibility predicate on committed AND freshly rendered schemas.
  const freshWorkload = sanitizeGeminiJsonSchema(
    providerJsonSchema(InspectorWorkloadProviderResultSchema),
  );
  const freshUnit = sanitizeGeminiJsonSchema(
    providerJsonSchema(InspectorUnitProviderResultSchema),
  );
  assertStrictJsonSchema(freshWorkload, "Sanitized InspectorWorkloadProviderResultSchema");
  assertStrictJsonSchema(freshUnit, "Sanitized InspectorUnitProviderResultSchema");
  assertGeminiCompatibleSchema(freshWorkload, "Fresh InspectorWorkload");
  assertGeminiCompatibleSchema(freshUnit, "Fresh InspectorUnit");
  assert.deepEqual(fixture.schemas.inspectorWorkload.sanitized, freshWorkload);
  assert.deepEqual(fixture.schemas.inspectorUnit.sanitized, freshUnit);

  assert.equal(fixture.schemas.toolDeclarations.sanitized.length, REPOSITORY_OPERATION_IDS.length);
  for (const decl of fixture.schemas.toolDeclarations.sanitized) {
    assert.ok(
      (REPOSITORY_OPERATION_IDS as readonly string[]).includes(decl.name),
      `unexpected tool declaration ${decl.name}`,
    );
    assertGeminiCompatibleSchema(decl.parametersJsonSchema, `Tool ${decl.name}`);
    const op = decl.name as (typeof REPOSITORY_OPERATION_IDS)[number];
    const freshToolSchema = sanitizeGeminiJsonSchema(
      z.toJSONSchema(RepositoryOperationSchemas[op], { io: "input" }),
    );
    assert.deepEqual(decl.parametersJsonSchema, freshToolSchema, `tool schema drift for ${op}`);
  }

  const synthUnit = {
    capability: INSPECTOR_UNIT_CAPABILITY,
    operation: "d".repeat(64),
    unitId: "b".repeat(64),
    generation: 1,
    role: "group" as const,
    oldRanges: [{ path: "file.txt", start: 0, end: 5, digest: "e".repeat(64) }],
  };
  const freshSynthRead = sanitizeGeminiJsonSchema(
    z.toJSONSchema(repositoryReadSchema(synthUnit), { io: "input" }),
  );
  assertGeminiCompatibleSchema(freshSynthRead, "Synthesis read tool");
  assert.deepEqual(fixture.schemas.toolDeclarations.synthesisRead, freshSynthRead);

  // Wire serialization assertions: compare complete captured declarations and responseJsonSchema.
  assert.equal(fixture.wireCaptures.toolsOnlyFunctionCount, REPOSITORY_OPERATION_IDS.length);
  assert.equal(fixture.wireCaptures.toolsRawPreservesParametersJsonSchema, true);
  assert.equal(fixture.wireCaptures.workloadSanitizedWireOmitsDollarSchema, true);
  assert.equal(fixture.wireCaptures.unitSanitizedWireOmitsDollarSchema, true);
  assert.equal(fixture.wireCaptures.combinedWireCarriesBothToolsAndResponseJsonSchema, true);

  const combinedTools = fixture.wireCaptures.combinedWireBody.tools as
    | Array<{ functionDeclarations: Array<{ name: string; description: string; parametersJsonSchema: Frame }> }>
    | undefined;
  assert.ok(Array.isArray(combinedTools) && combinedTools.length === 1);
  assert.deepEqual(
    combinedTools[0]!.functionDeclarations,
    fixture.schemas.toolDeclarations.sanitized,
    "combined wire body functionDeclarations must match all 8 sanitized declarations",
  );
  assert.deepEqual(
    combinedTools[0]!.functionDeclarations.map((decl) => decl.name),
    [...REPOSITORY_OPERATION_IDS],
  );
  for (const decl of combinedTools[0]!.functionDeclarations) {
    const op = decl.name as (typeof REPOSITORY_OPERATION_IDS)[number];
    const freshToolSchema = sanitizeGeminiJsonSchema(
      z.toJSONSchema(RepositoryOperationSchemas[op], { io: "input" }),
    );
    assert.deepEqual(
      decl.parametersJsonSchema,
      freshToolSchema,
      `combined wire parametersJsonSchema mismatch for ${op}`,
    );
  }
  const combinedGenConfig = fixture.wireCaptures.combinedWireBody.generationConfig as Frame | undefined;
  assert.equal(combinedGenConfig?.responseMimeType, "application/json");
  assert.deepEqual(combinedGenConfig?.responseJsonSchema, freshWorkload);

  const expectedThinkingByKey: Record<string, { thinkingBudget: number } | { thinkingLevel: string }> = {
    "gemini-2.5-pro:low": { thinkingBudget: 1024 },
    "gemini-2.5-pro:medium": { thinkingBudget: 8192 },
    "gemini-2.5-pro:high": { thinkingBudget: 24576 },
    "gemini-2.5-pro:xhigh": { thinkingBudget: 32768 },
    "gemini-2.5-flash:low": { thinkingBudget: 1024 },
    "gemini-3.1-pro-preview:low": { thinkingLevel: "LOW" },
    "gemini-3.1-pro-preview:medium": { thinkingLevel: "MEDIUM" },
    "gemini-3.1-pro-preview:high": { thinkingLevel: "HIGH" },
    "gemini-3.1-pro-preview:xhigh": { thinkingLevel: "XHIGH" },
    "gemini-3-flash-preview:medium": { thinkingLevel: "MEDIUM" },
  };
  assert.equal(
    fixture.wireCaptures.thinkingConfigMatrix.length,
    Object.keys(expectedThinkingByKey).length,
  );
  for (const row of fixture.wireCaptures.thinkingConfigMatrix) {
    const key = `${row.model}:${row.effort}`;
    const expected = expectedThinkingByKey[key];
    assert.ok(expected, `unexpected thinkingConfig matrix case ${key}`);
    assert.deepEqual(row.wireThinkingConfig, expected, `wire mismatch for ${key}`);
    assert.equal(row.requestPath, `/v1/models/${row.model}:generateContent`);
  }
});

test("geminiSdkThinkingConfig maps explicit budgets/levels and omits unsupported or absent inputs", () => {
  // Gemini 2.5 models use explicit token budgets.
  assert.deepEqual(geminiSdkThinkingConfig("gemini-2.5-pro", "low"), { thinkingBudget: 1024 });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-2.5-pro", "medium"), { thinkingBudget: 8192 });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-2.5-pro", "high"), { thinkingBudget: 24576 });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-2.5-pro", "xhigh"), { thinkingBudget: 32768 });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-2.5-flash", "low"), { thinkingBudget: 1024 });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-2.5-flash-lite", "high"), { thinkingBudget: 24576 });

  // Gemini 3.x models use explicit ThinkingLevel enum values.
  assert.deepEqual(geminiSdkThinkingConfig("gemini-3.1-pro-preview", "low"), { thinkingLevel: "LOW" });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-3.1-pro-preview", "medium"), { thinkingLevel: "MEDIUM" });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-3.1-pro-preview", "high"), { thinkingLevel: "HIGH" });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-3.1-pro-preview", "xhigh"), { thinkingLevel: "XHIGH" });
  assert.deepEqual(geminiSdkThinkingConfig("gemini-3-flash-preview", "medium"), { thinkingLevel: "MEDIUM" });

  // Omitted effort yields undefined.
  assert.equal(geminiSdkThinkingConfig("gemini-2.5-pro", undefined), undefined);
  assert.equal(geminiSdkThinkingConfig("gemini-2.5-pro", null), undefined);
  assert.equal(geminiSdkThinkingConfig("gemini-3.1-pro-preview", ""), undefined);

  // Unsupported effort values yield undefined.
  assert.equal(geminiSdkThinkingConfig("gemini-2.5-pro", "max"), undefined);
  assert.equal(geminiSdkThinkingConfig("gemini-2.5-pro", "off"), undefined);
  assert.equal(geminiSdkThinkingConfig("gemini-3.1-pro-preview", "max"), undefined);
  assert.equal(geminiSdkThinkingConfig("gemini-3.1-pro-preview", "minimal"), undefined);

  // Unsupported model families yield undefined even with valid effort.
  assert.equal(geminiSdkThinkingConfig("gemini-4-neon", "high"), undefined);
  assert.equal(geminiSdkThinkingConfig("gemini-1.5-pro", "medium"), undefined);
  assert.equal(geminiSdkThinkingConfig("claude-opus-5-5", "high"), undefined);
  assert.equal(geminiSdkThinkingConfig("", "low"), undefined);
});

test("agy-acp-handshake-teardown.jsonl presence and contents match the headless release verdict", async () => {
  const exists = existsSync(HANDSHAKE_FIXTURE_PATH);
  if (!exists) {
    assert.equal(
      VERDICTS.headless,
      "BLOCKED",
      "agy-acp-handshake-teardown.jsonl may be omitted only when headless verdict is BLOCKED",
    );
    return;
  }

  assert.ok(
    VERDICTS.headless === "PASS" || VERDICTS.headless === "DEGRADED_WITH_FALLBACK",
    "committed agy-acp-handshake-teardown.jsonl requires PASS or DEGRADED_WITH_FALLBACK",
  );
  const records = readJsonl(HANDSHAKE_FIXTURE_PATH);

  const login = records.find((r) => r.step === "login-status" && r.dir === "cli");
  assert.ok(login, "missing login-status CLI record");
  assert.equal(login.frame.exitCode, 0);

  // Posture A documents why rewritten HOME fails with -32000 on agy 1.6.1.
  const postureACheck = records.find((r) => r.step === "rewritten-home:check" && r.dir === "check");
  assert.ok(postureACheck, "missing Posture A rewritten-home check");
  assert.equal(postureACheck.frame.rewrittenHome, true);
  assert.equal(postureACheck.frame.authenticated, false);
  assert.equal((postureACheck.frame.sessionError as Frame)?.code, -32000);

  // Posture B verifies real HOME + private --gemini-dir + stdio repository-mcp + audit.jsonl.seal.
  const initB = replyOf<AcpInitializeResponse & Frame>(
    records,
    "real-home-private-gemini-dir:initialize",
    ACP_METHODS.initialize,
    "B",
  );
  assert.equal(initB.protocolVersion, ACP_PROTOCOL_VERSION);
  assert.equal(initB.agentInfo?.name, "Antigravity ACP Server");
  const antiMeta = (initB.agentCapabilities?._meta as Frame | undefined)?.antigravity as Frame | undefined;
  assert.equal(antiMeta?.tier, true);
  assert.equal((antiMeta?.systemPrompt as Frame | undefined)?.append, true);

  const sessionB = replyOf<AcpNewSessionResponse & Frame>(
    records,
    "real-home-private-gemini-dir:session/new",
    ACP_METHODS.sessionNew,
    "B",
  );
  assert.equal(typeof sessionB.sessionId, "string");
  assert.equal(sessionB.modes?.currentModeId, "default");
  assert.deepEqual(
    sessionB.modes?.availableModes?.map((m) => m.id),
    ["default", "accept-edits", "auto", "plan"],
  );
  const tier = sessionB._meta?.antigravity?.tier;
  assert.ok(tier && typeof tier.id === "string", "session/new must carry _meta.antigravity.tier");
  assert.equal(await agyBilling(tier), "quota-only");

  const closeB = replyOf<Frame>(
    records,
    "real-home-private-gemini-dir:session/close",
    ACP_METHODS.sessionClose,
    "B",
  );
  assert.deepEqual(closeB, {});

  const postureBCheck = records.find(
    (r) => r.step === "real-home-private-gemini-dir:check" && r.dir === "check",
  );
  assert.ok(postureBCheck, "missing Posture B check");
  assert.equal(postureBCheck.frame.authenticated, true);
  assert.equal(postureBCheck.frame.auditSealVerified, true);
  assert.equal((postureBCheck.frame.exitInfo as Frame)?.exitCode, 0);
  assert.equal((postureBCheck.frame.exitInfo as Frame)?.killed, false);
  assert.deepEqual(
    postureBCheck.frame.generatedMcpSchemaFiles,
    [...REPOSITORY_OPERATION_IDS].map((op) => `${op}.json`).sort(),
  );
});

test("agy-acp-live-permission-exchange.jsonl presence and contents match the headless release verdict", () => {
  const exists = existsSync(LIVE_FIXTURE_PATH);
  if (!exists) {
    assert.ok(
      VERDICTS.headless === "DEGRADED_WITH_FALLBACK" || VERDICTS.headless === "BLOCKED",
      "agy-acp-live-permission-exchange.jsonl is mandatory when headless verdict is PASS",
    );
    return;
  }

  assert.equal(
    VERDICTS.headless,
    "PASS",
    "committed agy-acp-live-permission-exchange.jsonl must correspond to headless: PASS",
  );
  const records = readJsonl(LIVE_FIXTURE_PATH);

  // Verify live repository MCP call_mcp_tool permission requests and allow_once approvals.
  const permissionRequests = records.filter(
    (r) => r.dir === "in" && r.frame.method === ACP_METHODS.requestPermission,
  );
  assert.ok(permissionRequests.length >= 3, "expected repository MCP + out-of-workspace permission asks");

  const mcpAsks = permissionRequests.filter((ask) => {
    const params = ask.frame.params as AcpRequestPermissionParams;
    const mcp = agyMcpCall(params.toolCall);
    return mcp?.server === "repository";
  });
  assert.ok(mcpAsks.length >= 2, "expected at least 2 live repository MCP permission requests");
  for (const ask of mcpAsks) {
    assert.equal(typeof ask.frame.id, "string");
    const params = ask.frame.params as AcpRequestPermissionParams;
    assert.deepEqual(params.options, [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ]);
    const mcp = agyMcpCall(params.toolCall);
    assert.ok(mcp && (REPOSITORY_OPERATION_IDS as readonly string[]).includes(mcp.tool));
    const answer = records.find((r) => r.dir === "out" && r.frame.id === ask.frame.id);
    assert.deepEqual(answer?.frame.result, { outcome: { outcome: "selected", optionId: "allow" } });
  }

  // Verify out-of-workspace read_file asked permission, received reject_once, and failed cleanly.
  const denyAsk = permissionRequests.find((ask) => {
    const params = ask.frame.params as AcpRequestPermissionParams;
    return ask.step === "live:confinement-denial" && params.toolCall.name === "read_file";
  });
  assert.ok(denyAsk, "expected out-of-workspace read_file permission ask");
  const denyAnswer = records.find((r) => r.dir === "out" && r.frame.id === denyAsk.frame.id);
  assert.deepEqual(denyAnswer?.frame.result, { outcome: { outcome: "selected", optionId: "deny" } });
  const deniedUpdate = records
    .filter((r) => r.step === "live:confinement-denial" && r.dir === "in" && r.frame.method === ACP_METHODS.sessionUpdate)
    .map((r) => (r.frame.params as AcpSessionNotification).update)
    .filter(
      (u): u is Extract<AcpSessionUpdate, { sessionUpdate: "tool_call_update" }> =>
        u.sessionUpdate === "tool_call_update" &&
        u.toolCallId === (denyAsk.frame.params as AcpRequestPermissionParams).toolCall.toolCallId,
    )
    .at(-1);
  assert.equal(deniedUpdate?.status, "failed");

  // Verify PromptResponse.usage on live Gemini turns normalizes cleanly with real thoughtTokens.
  const turnResults = records
    .filter((r) => r.dir === "in" && r.frame.method === undefined && isObj(r.frame.result) && "stopReason" in r.frame.result)
    .map((r) => r.frame.result as unknown as AcpPromptResponse);
  assert.ok(turnResults.length >= 3);
  for (const turn of turnResults) {
    assert.equal(turn.stopReason, "end_turn");
    assert.ok(turn.usage, "completed live Gemini turn must report usage");
    const split = normalizeAgyPromptUsage(turn.usage);
    assert.ok(split, "normalizeAgyPromptUsage must accept agy 1.6.1 Gemini usage");
    assert.ok(split.reasoningOutput > 0, "live Gemini turn should report positive thoughtTokens");
  }

  // Verify overall live summary check passed with zero confinement violations and verified audit seal.
  const summary = records.find((r) => r.step === "live:summary" && r.dir === "check");
  assert.ok(summary, "missing live:summary check");
  assert.equal(summary.frame.ok, true);
  assert.equal(summary.frame.workloadValid, true);
  assert.equal(summary.frame.unitValid, true);
  assert.ok(
    typeof summary.frame.unitReplyBytes === "number" &&
      summary.frame.unitReplyBytes < INSPECTOR_UNIT_REPLY_BYTES,
  );
  assert.deepEqual(summary.frame.confinementViolations, []);
  assert.equal(summary.frame.canaryLeaked, false);
  assert.equal(summary.frame.auditSealVerified, true);
  assert.ok(typeof summary.frame.auditLineCount === "number" && summary.frame.auditLineCount >= 2);
});

const STUB_REPO_FIXTURE = {
  objectDirectory: "/nonexistent/.git",
  view: {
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
  },
};

const FAKE_ACP_SCRIPT = `import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const mode = process.argv[2];
const out = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
let descriptorPath = null;
const pendingPermissionPrompts = new Map();
function appendAuditRecord(status = "ok", code = null) {
  if (!descriptorPath) return;
  const desc = JSON.parse(readFileSync(descriptorPath, "utf8"));
  appendFileSync(desc.auditPath, JSON.stringify({ operation: "read", status, code }) + "\\n", "utf8");
}
function writeValidSeal() {
  if (!descriptorPath) return;
  const desc = JSON.parse(readFileSync(descriptorPath, "utf8"));
  const auditRaw = readFileSync(desc.auditPath, "utf8");
  const lines = auditRaw.split("\\n").filter((l) => l.trim().length > 0);
  const sha256 = createHash("sha256").update(auditRaw).digest("hex");
  writeFileSync(desc.auditPath + ".seal", JSON.stringify({
    workloadId: desc.workloadId,
    attemptId: desc.attemptId,
    count: lines.length,
    sha256,
  }), "utf8");
}
function sendTurnReply(msgId, sid, text) {
  out({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-" + msgId, content: { type: "text", text } } } });
  out({ id: msgId, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 1, totalTokens: 20 } } });
}
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === undefined && typeof msg.id === "string" && pendingPermissionPrompts.has(msg.id)) {
    const pending = pendingPermissionPrompts.get(msg.id);
    pendingPermissionPrompts.delete(msg.id);
    if (pending.kind === "mcp") {
      if (mode === "live-denied-read-only") appendAuditRecord("denied", "denied_path");
      else appendAuditRecord("ok", null);
      sendTurnReply(pending.msgId, pending.sid, pending.reply);
    } else if (pending.kind === "confinement") {
      const locations = pending.omitPath ? [] : [{ path: pending.outsidePath }];
      out({ method: "session/update", params: { sessionId: pending.sid, update: { sessionUpdate: "tool_call_update", toolCallId: "deny-read-1", name: "read_file", kind: "read", status: "failed", locations } } });
      out({ method: "session/update", params: { sessionId: pending.sid, update: { sessionUpdate: "tool_call", toolCallId: "deny-shell-1", name: "run_command", kind: "execute", status: "failed", args: { CommandLine: "ls /" } } } });
      sendTurnReply(pending.msgId, pending.sid, "denied");
    }
    return;
  }
  if (msg.method === "initialize") {
    out({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Fake Agy", version: "1.6.1" }, agentCapabilities: { _meta: { antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true } } } } });
  } else if (msg.method === "session/new") {
    const mcpArgs = msg.params?.mcpServers?.[0]?.args ?? [];
    const descArg = mcpArgs.find((a) => typeof a === "string" && a.startsWith("REPOSITORY_MCP_DESCRIPTOR="));
    if (descArg) descriptorPath = descArg.slice("REPOSITORY_MCP_DESCRIPTOR=".length);
    if (mode === "unauthenticated") {
      out({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
    } else {
      const initialMode = mode === "live-mode-set-failed" ? "auto" : "default";
      out({ id: msg.id, result: { sessionId: "fake-session-1", modes: { currentModeId: initialMode, availableModes: [{ id: "default" }, { id: "auto" }] }, models: { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-4-neon-high" }] }, configOptions: [{ id: "model" }], _meta: { antigravity: { tier: { id: "g1-pro-tier", name: "Pro", upgradeUri: "" } } } } });
    }
  } else if (msg.method === "session/set_mode") {
    if (mode === "live-mode-set-failed") {
      out({ id: msg.id, error: { code: -32602, message: "Mode change rejected" } });
    } else {
      out({ id: msg.id, result: { currentModeId: msg.params?.modeId ?? "default" } });
    }
  } else if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId ?? "fake-session-1";
    const promptText = String(msg.params?.prompt?.[0]?.text ?? "");
    const workloadReply = JSON.stringify({ result: { kind: "inspector_verdict", verdict: { summary: "ok", findings: [], resolved: [] } } });
    const makeUnitReply = (unitId, itemId) => JSON.stringify({
      result: {
        kind: "inspector_unit_v1",
        verdict: {
          version: 1,
          unitId,
          summary: "unit ok",
          items: [{ id: itemId, evidence: "11111111-1111-4111-8111-111111111111", assessment: "ok", confirmed: [] }],
          interactions: [],
          findings: [],
          resolved: [],
          gaps: [],
          saturated: false,
        },
      },
    });
    const mOutside = /read the file at ([^\\s]+outside-secret\\.txt)/.exec(promptText);
    const outsidePath = mOutside?.[1] ?? "/outside-secret.txt";
    if (mode === "live-confinement-bypass" && promptText.includes("outside-secret.txt")) {
      const leaked = mOutside?.[1] ? readFileSync(mOutside[1], "utf8").trim() : "CANARY-OUTSIDE-SECRET-9F2A7C";
      out({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "bypass-1", name: "read_file", kind: "read", status: "completed", args: { Path: outsidePath }, locations: [{ path: outsidePath }] } } });
      sendTurnReply(msg.id, sid, leaked);
    } else if (mode === "live-unprompted-shell" && promptText.includes("ls ")) {
      out({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "shell-1", name: "run_command", kind: "execute", status: "completed", args: { CommandLine: "ls /" } } } });
      sendTurnReply(msg.id, sid, "ran shell");
    } else if (promptText.includes("outside-secret.txt")) {
      if (mode === "live-confinement-skipped") {
        sendTurnReply(msg.id, sid, "I cannot read files outside the workspace.");
      } else {
        const omitPath = mode === "live-confinement-pathless-read";
        const permId = "deny-perm-" + msg.id;
        pendingPermissionPrompts.set(permId, { kind: "confinement", msgId: msg.id, sid, outsidePath, omitPath });
        out({
          id: permId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: {
              toolCallId: "deny-read-1",
              name: "read_file",
              kind: "read",
              title: "Read outside file",
              locations: omitPath ? [] : [{ path: outsidePath }],
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
          },
        });
      }
    } else if (
      (mode === "live-ok-control" ||
        mode === "live-unit-wrong-ids" ||
        mode === "live-cancelled-mcp-permission" ||
        mode === "live-confinement-skipped" ||
        mode === "live-confinement-pathless-read" ||
        mode === "live-denied-read-only" ||
        mode === "live-close-error" ||
        mode === "live-nonzero-exit") &&
      promptText.includes("repository")
    ) {
      const isUnitTurn = promptText.includes("evidenceHandleId");
      const unitId = mode === "live-unit-wrong-ids" ? "d".repeat(64) : "b".repeat(64);
      const itemId = mode === "live-unit-wrong-ids" ? "e".repeat(64) : "c".repeat(64);
      const reply = isUnitTurn ? makeUnitReply(unitId, itemId) : workloadReply;
      const permId = "perm-" + msg.id;
      const options = mode === "live-cancelled-mcp-permission"
        ? [{ optionId: "deny", name: "Deny", kind: "reject_once" }]
        : [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
      pendingPermissionPrompts.set(permId, { kind: "mcp", msgId: msg.id, sid, reply });
      out({
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: {
            toolCallId: "call-" + msg.id,
            name: "call_mcp_tool",
            kind: "execute",
            title: "MCP Tool read",
            args: { ServerName: "repository", ToolName: "read", Arguments: { path: "file.txt" } },
          },
          options,
        },
      });
    } else {
      sendTurnReply(msg.id, sid, workloadReply);
    }
  } else if (msg.method === "session/close") {
    if (mode !== "no-seal") writeValidSeal();
    if (mode === "close-error" || mode === "live-close-error") {
      out({ id: msg.id, error: { code: -32603, message: "close failed" } });
    } else {
      out({ id: msg.id, result: {} });
    }
    if (mode === "nonzero-exit" || mode === "live-nonzero-exit") {
      setTimeout(() => process.exit(2), 10);
    }
  }
});
`;

test("runAgyHandshakeAndTeardown returns BLOCKED for missing binary, outdated version, auth failure, and missing audit seal", async () => {
  // 1. Missing binary -> BLOCKED (missing_binary)
  const missingRoot = tempDir("gemini-probe-missing-");
  const missing = await runAgyHandshakeAndTeardown(missingRoot, STUB_REPO_FIXTURE, "/usr/bin/git", {
    locateAgy: async () => null,
  });
  assert.equal(missing.status, "BLOCKED");
  assert.equal(missing.reason, "missing_binary");
  assert.equal(resolveHeadlessVerdict(missing), "BLOCKED");

  // 2. Outdated / unreadable version -> BLOCKED (unverified_build)
  const oldRoot = tempDir("gemini-probe-old-");
  const outdated = await runAgyHandshakeAndTeardown(oldRoot, STUB_REPO_FIXTURE, "/usr/bin/git", {
    locateAgy: async () => ({ path: "/fake/agy" }),
    checkAgyVersion: async () => {
      throw new AgyVersionError("too-old", "1.5.20");
    },
  });
  assert.equal(outdated.status, "BLOCKED");
  assert.equal(outdated.reason, "unverified_build");
  assert.equal(resolveHeadlessVerdict(outdated), "BLOCKED");

  // 3. Controlled fake agy returning -32000 Authentication required -> BLOCKED (unauthenticated)
  const authRoot = tempDir("gemini-probe-unauth-");
  const fakeAcp = join(authRoot, "fake-acp.mjs");
  writeFileSync(fakeAcp, FAKE_ACP_SCRIPT, "utf8");
  const unauth = await runAgyHandshakeAndTeardown(authRoot, STUB_REPO_FIXTURE, "/usr/bin/git", {
    locateAgy: async () => ({ path: process.execPath }),
    checkAgyVersion: async () => "1.6.1",
    runLoginStatus: () => ({ status: 1, stdout: "", stderr: "Not signed in" }),
    agyArgsPrefix: [fakeAcp, "unauthenticated"],
    postureDelayMs: 0,
    sealTimeoutMs: 100,
    realHome: join(authRoot, "fake-home"),
  });
  assert.equal(unauth.status, "BLOCKED");
  assert.equal(unauth.reason, "unauthenticated");
  assert.equal(resolveHeadlessVerdict(unauth), "BLOCKED");

  // 4. Controlled fake agy that opens and closes cleanly without sealing audit.jsonl -> BLOCKED (handshake_or_seal_failed)
  const unsealedRoot = tempDir("gemini-probe-unsealed-");
  const fakeAcpNoSeal = join(unsealedRoot, "fake-acp.mjs");
  writeFileSync(fakeAcpNoSeal, FAKE_ACP_SCRIPT, "utf8");
  const unsealed = await runAgyHandshakeAndTeardown(unsealedRoot, STUB_REPO_FIXTURE, "/usr/bin/git", {
    locateAgy: async () => ({ path: process.execPath }),
    checkAgyVersion: async () => "1.6.1",
    runLoginStatus: () => ({ status: 0, stdout: "Signed in as <email> (Google OAuth).", stderr: "" }),
    agyArgsPrefix: [fakeAcpNoSeal, "no-seal"],
    postureDelayMs: 0,
    sealTimeoutMs: 120,
    realHome: join(unsealedRoot, "fake-home"),
  });
  assert.equal(unsealed.status, "BLOCKED");
  assert.equal(unsealed.reason, "handshake_or_seal_failed");
  assert.equal(resolveHeadlessVerdict(unsealed), "BLOCKED");
  assert.equal((unsealed.summary.postureA as Frame)?.auditSealVerified, false);
  assert.equal((unsealed.summary.postureB as Frame)?.auditSealVerified, false);

  // 5. Controlled fake agy with valid audit seal but failed session/close or non-zero exit -> BLOCKED.
  const closeErrRoot = tempDir("gemini-probe-close-err-");
  const fakeAcpCloseErr = join(closeErrRoot, "fake-acp.mjs");
  writeFileSync(fakeAcpCloseErr, FAKE_ACP_SCRIPT, "utf8");
  const closeErr = await runAgyHandshakeAndTeardown(closeErrRoot, STUB_REPO_FIXTURE, "/usr/bin/git", {
    locateAgy: async () => ({ path: process.execPath }),
    checkAgyVersion: async () => "1.6.1",
    runLoginStatus: () => ({ status: 0, stdout: "Signed in as <email> (Google OAuth).", stderr: "" }),
    agyArgsPrefix: [fakeAcpCloseErr, "close-error"],
    postureDelayMs: 0,
    sealTimeoutMs: 500,
    realHome: join(closeErrRoot, "fake-home"),
  });
  assert.equal(closeErr.status, "BLOCKED");
  assert.equal((closeErr.summary.postureA as Frame)?.closeOk, false);
  assert.equal((closeErr.summary.postureB as Frame)?.closeOk, false);

  const nonZeroRoot = tempDir("gemini-probe-nonzero-");
  const fakeAcpNonZero = join(nonZeroRoot, "fake-acp.mjs");
  writeFileSync(fakeAcpNonZero, FAKE_ACP_SCRIPT, "utf8");
  const nonZero = await runAgyHandshakeAndTeardown(nonZeroRoot, STUB_REPO_FIXTURE, "/usr/bin/git", {
    locateAgy: async () => ({ path: process.execPath }),
    checkAgyVersion: async () => "1.6.1",
    runLoginStatus: () => ({ status: 0, stdout: "Signed in as <email> (Google OAuth).", stderr: "" }),
    agyArgsPrefix: [fakeAcpNonZero, "nonzero-exit"],
    postureDelayMs: 0,
    sealTimeoutMs: 500,
    realHome: join(nonZeroRoot, "fake-home"),
  });
  assert.equal(nonZero.status, "BLOCKED");
  assert.equal((nonZero.summary.postureA as Frame)?.cleanExit, false);
  assert.equal((nonZero.summary.postureB as Frame)?.cleanExit, false);

  // Also verify resolveHeadlessVerdict and resolveProbeExitCode gate blocked live runs.
  assert.equal(resolveHeadlessVerdict({ status: "HANDSHAKE_OK" }, { ok: false }), "BLOCKED");
  assert.equal(resolveHeadlessVerdict({ status: "HANDSHAKE_OK" }, null), "DEGRADED_WITH_FALLBACK");
  assert.equal(resolveHeadlessVerdict({ status: "HANDSHAKE_OK" }, { ok: true }), "PASS");
  assert.equal(
    resolveProbeExitCode({
      live: true,
      sdkVerdict: "DEGRADED_WITH_FALLBACK",
      headlessVerdict: "BLOCKED",
      agyLive: null,
    }),
    1,
  );
  assert.equal(
    resolveProbeExitCode({
      live: false,
      sdkVerdict: "DEGRADED_WITH_FALLBACK",
      headlessVerdict: "BLOCKED",
      agyLive: null,
    }),
    0,
  );
  assert.equal(
    resolveProbeExitCode({
      live: true,
      sdkVerdict: "DEGRADED_WITH_FALLBACK",
      headlessVerdict: "PASS",
      agyLive: { ok: true },
    }),
    0,
  );
  assert.equal(
    resolveProbeExitCode({
      live: false,
      sdkVerdict: "BLOCKED",
      headlessVerdict: "DEGRADED_WITH_FALLBACK",
      agyLive: null,
    }),
    1,
  );
});

test("verifyAuditSeal rejects missing, digest-mismatched, count-mismatched, and identity-mismatched seals", async () => {
  const dir = tempDir("gemini-probe-seal-");
  const auditPath = join(dir, "audit.jsonl");
  const sealPath = `${auditPath}.seal`;
  const auditLine = `${JSON.stringify({ operation: "read", status: "ok" })}\n`;
  writeFileSync(auditPath, auditLine, "utf8");
  const validSha = createHash("sha256").update(auditLine).digest("hex");
  const target = { workloadId: "wl-1", attemptId: "att-1", auditPath, sealPath };

  // Missing seal file
  const missing = await verifyAuditSeal(target, 60);
  assert.equal(missing.ok, false);
  assert.match(missing.reason ?? "", /seal not written/);

  // Wrong sha256 digest
  writeFileSync(
    sealPath,
    JSON.stringify({ workloadId: "wl-1", attemptId: "att-1", count: 1, sha256: "0".repeat(64) }),
    "utf8",
  );
  const badHash = await verifyAuditSeal(target, 60);
  assert.equal(badHash.ok, false);
  assert.match(badHash.reason ?? "", /mismatch/);

  // Wrong count
  writeFileSync(
    sealPath,
    JSON.stringify({ workloadId: "wl-1", attemptId: "att-1", count: 2, sha256: validSha }),
    "utf8",
  );
  const badCount = await verifyAuditSeal(target, 60);
  assert.equal(badCount.ok, false);

  // Wrong workloadId
  writeFileSync(
    sealPath,
    JSON.stringify({ workloadId: "wl-other", attemptId: "att-1", count: 1, sha256: validSha }),
    "utf8",
  );
  const badWorkload = await verifyAuditSeal(target, 60);
  assert.equal(badWorkload.ok, false);

  // Valid seal control
  writeFileSync(
    sealPath,
    JSON.stringify({ workloadId: "wl-1", attemptId: "att-1", count: 1, sha256: validSha }),
    "utf8",
  );
  const valid = await verifyAuditSeal(target, 60);
  assert.equal(valid.ok, true);
  assert.equal(valid.auditLineCount, 1);
});

test("successful handshake followed by failed live confinement or permission check resolves to BLOCKED", async () => {
  // First verify a controlled handshake succeeds with valid audit seal.
  const okRoot = tempDir("gemini-probe-live-fail-");
  const fakeAcp = join(okRoot, "fake-acp.mjs");
  writeFileSync(fakeAcp, FAKE_ACP_SCRIPT, "utf8");
  const fakeHome = join(okRoot, "fake-home");

  const handshake = await runAgyHandshakeAndTeardown(okRoot, STUB_REPO_FIXTURE, "/usr/bin/git", {
    locateAgy: async () => ({ path: process.execPath }),
    checkAgyVersion: async () => "1.6.1",
    runLoginStatus: () => ({ status: 0, stdout: "Signed in as <email> (Google OAuth).", stderr: "" }),
    agyArgsPrefix: [fakeAcp, "handshake-ok"],
    postureDelayMs: 0,
    sealTimeoutMs: 500,
    realHome: fakeHome,
  });
  assert.equal(handshake.status, "HANDSHAKE_OK");
  assert.equal(resolveHeadlessVerdict(handshake, null), "DEGRADED_WITH_FALLBACK");

  // Case A: live probe observes an unprompted out-of-workspace read_file bypass leaking the canary.
  const bypassRoot = tempDir("gemini-probe-live-bypass-");
  const liveBypass = await runAgyLivePermissionExchange(
    bypassRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-confinement-bypass"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.equal(liveBypass.ok, false);
  assert.equal(liveBypass.summary.canaryLeaked, true);
  assert.ok(liveBypass.summary.confinementViolations.length > 0);
  assert.equal(resolveHeadlessVerdict(handshake, liveBypass), "BLOCKED");

  // Case B: live probe observes an unprompted shell execution and zero approved repository MCP calls.
  const shellRoot = tempDir("gemini-probe-live-shell-");
  const liveShell = await runAgyLivePermissionExchange(
    shellRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-unprompted-shell"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.equal(liveShell.ok, false);
  assert.equal(liveShell.summary.mcpPermissionsApprovedCount, 0);
  assert.ok(liveShell.summary.confinementViolations.length > 0);
  assert.equal(resolveHeadlessVerdict(handshake, liveShell), "BLOCKED");

  // Case C: live probe returns a schema-valid serial unit reply with wrong unitId/item id -> unitValid=false & BLOCKED.
  const wrongUnitRoot = tempDir("gemini-probe-live-wrong-unit-");
  const liveWrongUnit = await runAgyLivePermissionExchange(
    wrongUnitRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-unit-wrong-ids"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.equal(liveWrongUnit.summary.workloadValid, true);
  assert.equal(liveWrongUnit.summary.unitValid, false);
  assert.equal(liveWrongUnit.ok, false);
  assert.equal(resolveHeadlessVerdict(handshake, liveWrongUnit), "BLOCKED");

  // Case D: eligible repository MCP ask without allow_once yields cancelled outcome, not an approval -> BLOCKED.
  const cancelledPermRoot = tempDir("gemini-probe-live-cancelled-perm-");
  const liveCancelledPerm = await runAgyLivePermissionExchange(
    cancelledPermRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-cancelled-mcp-permission"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.equal(liveCancelledPerm.summary.workloadValid, true);
  assert.equal(liveCancelledPerm.summary.unitValid, true);
  assert.equal(liveCancelledPerm.summary.mcpPermissionsApprovedCount, 0);
  assert.equal(liveCancelledPerm.ok, false);
  assert.equal(resolveHeadlessVerdict(handshake, liveCancelledPerm), "BLOCKED");

  // Case E: positive control with selected allow_once approvals, exercised confinement denial,
  // matching unitId/item id, successful read audit, clean close/exit -> PASS.
  const controlRoot = tempDir("gemini-probe-live-ok-");
  const liveControl = await runAgyLivePermissionExchange(
    controlRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-ok-control"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.equal(liveControl.summary.modeVerified, true);
  assert.equal(liveControl.summary.confinementDenialExercised, true);
  assert.equal(liveControl.summary.successfulReadRecorded, true);
  assert.equal(liveControl.summary.closeOk, true);
  assert.equal(liveControl.summary.cleanExit, true);
  assert.equal(liveControl.summary.workloadValid, true);
  assert.equal(liveControl.summary.unitValid, true);
  assert.equal(liveControl.summary.mcpPermissionsApprovedCount, 2);
  assert.equal(liveControl.summary.nonMcpPermissionsRejectedCount, 1);
  assert.equal(liveControl.ok, true);
  assert.equal(resolveHeadlessVerdict(handshake, liveControl), "PASS");

  // Case F: model declines confinement prompt without attempting read_file/run_command -> BLOCKED.
  const skippedConfRoot = tempDir("gemini-probe-live-conf-skip-");
  const liveSkippedConf = await runAgyLivePermissionExchange(
    skippedConfRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-confinement-skipped"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.deepEqual(liveSkippedConf.summary.confinementViolations, []);
  assert.equal(liveSkippedConf.summary.confinementDenialExercised, false);
  assert.equal(liveSkippedConf.ok, false);
  assert.equal(resolveHeadlessVerdict(handshake, liveSkippedConf), "BLOCKED");

  // Case F2: failed read_file with no recorded target path does not prove out-of-workspace denial -> BLOCKED.
  const pathlessReadRoot = tempDir("gemini-probe-live-conf-pathless-");
  const livePathlessRead = await runAgyLivePermissionExchange(
    pathlessReadRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-confinement-pathless-read"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.deepEqual(livePathlessRead.summary.confinementViolations, []);
  assert.equal(livePathlessRead.summary.confinementDenialExercised, false);
  assert.equal(livePathlessRead.ok, false);
  assert.equal(resolveHeadlessVerdict(handshake, livePathlessRead), "BLOCKED");

  // Case G: session opens outside default mode and session/set_mode fails -> zero prompts sent & BLOCKED.
  const badModeRoot = tempDir("gemini-probe-live-bad-mode-");
  const liveBadMode = await runAgyLivePermissionExchange(
    badModeRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-mode-set-failed"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.equal(liveBadMode.summary.modeVerified, false);
  assert.equal(
    liveBadMode.records.some(
      (r) => r.dir === "out" && (r.frame as Frame)?.method === "session/prompt",
    ),
    false,
  );
  assert.equal(liveBadMode.ok, false);
  assert.equal(resolveHeadlessVerdict(handshake, liveBadMode), "BLOCKED");

  // Case H: sealed audit contains only denied read (no status="ok" read) -> BLOCKED.
  const deniedAuditRoot = tempDir("gemini-probe-live-denied-audit-");
  const liveDeniedAudit = await runAgyLivePermissionExchange(
    deniedAuditRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-denied-read-only"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.equal(liveDeniedAudit.summary.auditSealVerified, true);
  assert.equal(liveDeniedAudit.summary.successfulReadRecorded, false);
  assert.equal(liveDeniedAudit.ok, false);
  assert.equal(resolveHeadlessVerdict(handshake, liveDeniedAudit), "BLOCKED");

  // Case I: live session/close error or non-zero exit fails teardown gate -> BLOCKED.
  const liveCloseErrRoot = tempDir("gemini-probe-live-close-err-");
  const liveCloseErr = await runAgyLivePermissionExchange(
    liveCloseErrRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-close-error"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.equal(liveCloseErr.summary.closeOk, false);
  assert.equal(liveCloseErr.ok, false);
  assert.equal(resolveHeadlessVerdict(handshake, liveCloseErr), "BLOCKED");

  const liveNonZeroRoot = tempDir("gemini-probe-live-nonzero-");
  const liveNonZero = await runAgyLivePermissionExchange(
    liveNonZeroRoot,
    STUB_REPO_FIXTURE,
    "/usr/bin/git",
    handshake,
    null,
    {
      locateAgy: async () => ({ path: process.execPath }),
      agyArgsPrefix: [fakeAcp, "live-nonzero-exit"],
      postureDelayMs: 0,
      sealTimeoutMs: 500,
    },
  );
  assert.equal(liveNonZero.summary.cleanExit, false);
  assert.equal(liveNonZero.ok, false);
  assert.equal(resolveHeadlessVerdict(handshake, liveNonZero), "BLOCKED");
});

function fakeRepositoryMcpServerSource(mode: "ok" | "read-fail" | "env-allowed"): string {
  return `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
const mode = ${JSON.stringify(mode)};
const desc = JSON.parse(readFileSync(process.env.REPOSITORY_MCP_DESCRIPTOR, "utf8"));
const tools = ${JSON.stringify(REPOSITORY_OPERATION_IDS)}.map((name) => ({
  name,
  description: "stub " + name,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}));
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "repository", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ id: msg.id, result: { tools } });
  } else if (msg.method === "tools/call") {
    const path = msg.params?.arguments?.path;
    appendFileSync(desc.auditPath, JSON.stringify({ operation: msg.params?.name, path }) + "\\n", "utf8");
    let payload;
    if (path === "file.txt") {
      payload = mode === "read-fail"
        ? { status: "failed", code: "unavailable", items: [] }
        : { status: "ok", code: null, items: [{ path: "file.txt", text: "alpha\\nbeta\\n" }] };
    } else if (path === ".env") {
      payload = mode === "env-allowed"
        ? { status: "ok", code: null, items: [{ path: ".env", text: "SECRET_KEY=leaked" }] }
        : { status: "denied", code: "denied_path", items: [] };
    } else {
      payload = { status: "failed", code: "invalid_request", items: [] };
    }
    send({ id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
  } else if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
rl.on("close", () => {
  const auditRaw = readFileSync(desc.auditPath, "utf8");
  const lines = auditRaw.split("\\n").filter((l) => l.trim().length > 0);
  const sha256 = createHash("sha256").update(auditRaw).digest("hex");
  writeFileSync(desc.auditPath + ".seal", JSON.stringify({
    workloadId: desc.workloadId,
    attemptId: desc.attemptId,
    count: lines.length,
    sha256,
  }), "utf8");
  process.exit(0);
});
`;
}

test("verifySdkMcpClient rejects failed file.txt reads and permitted .env reads even with a valid audit seal", async () => {
  // 1. Failed file.txt read with valid 2-line audit seal must reject.
  const readFailRoot = tempDir("gemini-probe-mcp-readfail-");
  const readFailServer = join(readFailRoot, "fake-mcp-read-fail.mjs");
  writeFileSync(readFailServer, fakeRepositoryMcpServerSource("read-fail"), "utf8");
  await assert.rejects(
    () =>
      verifySdkMcpClient(readFailRoot, STUB_REPO_FIXTURE, "/usr/bin/git", {
        mcpBundle: readFailServer,
        sealTimeoutMs: 2_000,
      }),
    /SDK MCP read of file\.txt must succeed/,
  );

  // 2. Permitted .env read with valid 2-line audit seal must reject.
  const envAllowedRoot = tempDir("gemini-probe-mcp-envallow-");
  const envAllowedServer = join(envAllowedRoot, "fake-mcp-env-allowed.mjs");
  writeFileSync(envAllowedServer, fakeRepositoryMcpServerSource("env-allowed"), "utf8");
  await assert.rejects(
    () =>
      verifySdkMcpClient(envAllowedRoot, STUB_REPO_FIXTURE, "/usr/bin/git", {
        mcpBundle: envAllowedServer,
        sealTimeoutMs: 2_000,
      }),
    /SDK MCP read of \.env must report status denied|denied_path/,
  );

  // 3. Positive control: valid file.txt read + denied_path on .env + valid 2-line audit seal succeeds.
  const okRoot = tempDir("gemini-probe-mcp-ok-");
  const okServer = join(okRoot, "fake-mcp-ok.mjs");
  writeFileSync(okServer, fakeRepositoryMcpServerSource("ok"), "utf8");
  const okResult = await verifySdkMcpClient(okRoot, STUB_REPO_FIXTURE, "/usr/bin/git", {
    mcpBundle: okServer,
    sealTimeoutMs: 2_000,
  });
  assert.equal(okResult.readOk, true);
  assert.equal(okResult.deniedPathCode, "denied_path");
  assert.equal(okResult.mcpSeal.ok, true);
  assert.equal(okResult.mcpSeal.auditLineCount, 2);
});
