import { randomUUID } from "node:crypto";
import {
  GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS,
  normalizeGeminiTokenUsage,
} from "@shared/gemini-pricing.ts";
import {
  REPOSITORY_OPERATION_IDS,
  repositoryResultContract,
  type GeminiWorkloadUsage,
  type PersonaWorkloadRequest,
  type WorkloadBilling,
} from "@shared/repository-access.ts";
import { geminiGenAiAuth, GEMINI_SDK_NO_CREDENTIAL, type GeminiGenAiAuth } from "../../llm/gemini-sdk.ts";
import { validateLlmImages } from "../../llm/images.ts";
import { providerJsonSchema } from "../../llm/json-schema.ts";
import {
  isContextExhaustion,
  isPromptOverflow,
  isUsageExhaustion,
  ProviderFailure,
  type ProviderFailureTelemetry,
} from "../../llm/provider-failure.ts";
import {
  ProviderTelemetryError,
  RepositoryCapabilityError,
  type RepositoryProviderLaunch,
  type RepositoryProviderResult,
} from "./contracts.ts";

/** Subset of a Gemini `@google/genai` function call read by the tool loop. */
export interface GeminiSdkFunctionCall {
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly args?: Record<string, unknown> | undefined;
}

/** Content part exchanged with `@google/genai` during multi-turn tool use. */
export interface GeminiSdkPart {
  readonly text?: string | undefined;
  readonly inlineData?: { readonly mimeType: string; readonly data: string } | undefined;
  readonly functionCall?: GeminiSdkFunctionCall | undefined;
  readonly functionResponse?: {
    readonly id?: string | undefined;
    readonly name: string;
    readonly response: Record<string, unknown>;
  } | undefined;
  readonly thought?: boolean | undefined;
  readonly thoughtSignature?: string | undefined;
  readonly [key: string]: unknown;
}

/** Conversation turn exchanged with `@google/genai`. */
export interface GeminiSdkContent {
  readonly role?: string | undefined;
  readonly parts?: readonly GeminiSdkPart[] | undefined;
}

/** Tool declaration forwarded to `@google/genai`. */
export interface GeminiSdkFunctionDeclaration {
  readonly name: string;
  readonly description?: string | undefined;
  readonly parametersJsonSchema: Record<string, unknown>;
}

/** Thinking configuration forwarded to `@google/genai` for Gemini 2.5 / 3.x models. */
export type GeminiSdkThinkingConfig =
  | { readonly thinkingBudget: number }
  | { readonly thinkingLevel: "LOW" | "MEDIUM" | "HIGH" | "XHIGH" };

/** Request shape sent to `@google/genai`'s `models.generateContent`. */
export interface GeminiSdkGenerateRequest {
  model: string;
  contents: GeminiSdkContent[];
  config: {
    abortSignal: AbortSignal;
    systemInstruction?: string;
    tools?: Array<{ functionDeclarations: GeminiSdkFunctionDeclaration[] }>;
    responseMimeType?: "application/json";
    responseJsonSchema?: Record<string, unknown>;
    thinkingConfig?: GeminiSdkThinkingConfig;
  };
}

/** Subset of a `@google/genai` `GenerateContentResponse` read by this provider. */
export interface GeminiSdkGenerateResponse {
  readonly text?: string | undefined;
  readonly functionCalls?: readonly GeminiSdkFunctionCall[] | undefined;
  readonly usageMetadata?: Record<string, unknown> | undefined;
  readonly responseId?: string | undefined;
  readonly modelVersion?: string | undefined;
  readonly promptFeedback?: { readonly blockReason?: string | undefined } | undefined;
  readonly candidates?: ReadonlyArray<{
    readonly finishReason?: string | undefined;
    readonly content?: GeminiSdkContent | undefined;
  }> | undefined;
}

/** Minimal `@google/genai` client surface used by the Local Inspector provider. */
export interface GeminiSdkRepositoryClient {
  models: {
    generateContent(request: GeminiSdkGenerateRequest): Promise<GeminiSdkGenerateResponse>;
  };
}

/** Minimal MCP client surface used to drive `dist/repository-mcp/server.mjs`. */
export interface GeminiRepositoryMcpClient {
  listTools(): Promise<{
    tools: ReadonlyArray<{
      readonly name: string;
      readonly description?: string | undefined;
      readonly inputSchema?: Record<string, unknown> | undefined;
    }>;
  }>;
  callTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<{
    readonly isError?: boolean | undefined;
    readonly content?: ReadonlyArray<{ readonly type?: string | undefined; readonly text?: string | undefined }> | undefined;
  }>;
  close(): Promise<void>;
}

/**
 * Unified MCP client factory contract shared by `createDefaultMcpClient` and injected test factories.
 *
 * Implementations observe `signal` during acquisition and clean up partially acquired resources
 * within `closeGraceMs` before rejecting; `acquireMcpClient` additionally bounds stalled factories
 * and closes any client resolved after cancellation.
 */
export type GeminiRepositoryMcpFactory = (
  launch: RepositoryProviderLaunch,
  signal: AbortSignal,
  closeGraceMs: number,
) => GeminiRepositoryMcpClient | Promise<GeminiRepositoryMcpClient>;

/** Optional dependency injection overrides for offline tests and localhost probes. */
export interface GeminiSdkRepositoryDeps {
  createClient?: (
    auth: GeminiGenAiAuth,
    launch: RepositoryProviderLaunch,
  ) => GeminiSdkRepositoryClient | Promise<GeminiSdkRepositoryClient>;
  createMcpClient?: GeminiRepositoryMcpFactory;
  /** Maximum time to wait for MCP startup-abort cleanup or `mcpClient.close()` teardown. */
  closeGraceMs?: number;
}

const DEFAULT_MCP_CLOSE_GRACE_MS = 5_000;

async function closeWithGrace(closeFn: () => Promise<void>, graceMs: number): Promise<void> {
  const boundedMs = Math.max(1, graceMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closeFn().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, boundedMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const ALLOWED_OPERATIONS = new Set<string>(REPOSITORY_OPERATION_IDS);

const STAGE_1_SYSTEM_INSTRUCTION = [
  "You are running a read-only Local Inspector repository review.",
  "Inspect the submitted repository strictly through the provided repository tools.",
  "Complete every required file read, search, or verification query before finishing.",
  "When you have gathered all required evidence, finish without calling further tools so the final step can format your verdict as strict JSON.",
].join(" ");

const STAGE_2_FINALIZE_PROMPT =
  "Repository inspection is complete. Return ONLY the final JSON object matching the required response schema, grounded strictly in the repository tool results already gathered above.";

const sanitizedOutputSchemas = new WeakMap<object, Record<string, unknown>>();

/**
 * Deterministic JSON Schema sanitizer for `@google/genai` `responseJsonSchema` and
 * `parametersJsonSchema` (verified in Phase 1 spike):
 * - Strips root `$schema`.
 * - Normalizes integer `exclusiveMinimum: n` to `minimum: n + 1`.
 * - Preserves `const`, `enum`, `type` arrays, `anyOf`, `additionalProperties: false`, `required`, and bounds.
 */
export function sanitizeGeminiJsonSchema(node: unknown, isRoot = true): Record<string, unknown> {
  return sanitizeSchemaNode(node, isRoot) as Record<string, unknown>;
}

function sanitizeSchemaNode(node: unknown, isRoot: boolean): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((item) => sanitizeSchemaNode(item, false));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (isRoot && key === "$schema") continue;
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      out.properties = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([propName, propSchema]) => [
          propName,
          sanitizeSchemaNode(propSchema, false),
        ]),
      );
      continue;
    }
    if (key === "items" || key === "anyOf" || key === "oneOf" || key === "allOf") {
      out[key] = sanitizeSchemaNode(value, false);
      continue;
    }
    if (key === "additionalProperties" && value && typeof value === "object") {
      out[key] = sanitizeSchemaNode(value, false);
      continue;
    }
    out[key] = value;
  }
  if (
    out.type === "integer" &&
    typeof out.exclusiveMinimum === "number" &&
    Number.isInteger(out.exclusiveMinimum) &&
    out.minimum === undefined
  ) {
    out.minimum = out.exclusiveMinimum + 1;
    delete out.exclusiveMinimum;
  }
  return out;
}

/**
 * Map a Mission Control effort level to `@google/genai` `thinkingConfig` per Phase 1 spike:
 * - Gemini 2.5 models use `thinkingBudget` (`low: 1024`, `medium: 8192`, `high: 24576`, `xhigh: 32768`).
 * - Gemini 3.x models use `thinkingLevel` (`LOW`, `MEDIUM`, `HIGH`, `XHIGH`).
 * - Absent/unsupported efforts and other model families omit `thinkingConfig`.
 */
export function geminiSdkThinkingConfig(
  model: string,
  effort: PersonaWorkloadRequest["execution"]["effort"] | null | undefined,
): GeminiSdkThinkingConfig | undefined {
  if (!effort) return undefined;
  const trimmed = model.trim();
  if (/^gemini-3(?:\.|-)/.test(trimmed)) {
    const levels: Partial<Record<string, "LOW" | "MEDIUM" | "HIGH" | "XHIGH">> = {
      low: "LOW",
      medium: "MEDIUM",
      high: "HIGH",
      xhigh: "XHIGH",
    };
    const thinkingLevel = levels[effort];
    return thinkingLevel ? { thinkingLevel } : undefined;
  }
  if (trimmed.startsWith("gemini-2.5-")) {
    const budgets: Partial<Record<string, number>> = {
      low: 1024,
      medium: 8192,
      high: 24576,
      xhigh: 32768,
    };
    const thinkingBudget = budgets[effort];
    return thinkingBudget !== undefined ? { thinkingBudget } : undefined;
  }
  return undefined;
}

function sanitizedRepositoryOutputSchema(request: PersonaWorkloadRequest): Record<string, unknown> {
  const { providerSchema } = repositoryResultContract(request);
  let schema = sanitizedOutputSchemas.get(providerSchema);
  if (!schema) {
    schema = sanitizeGeminiJsonSchema(providerJsonSchema(providerSchema));
    sanitizedOutputSchemas.set(providerSchema, schema);
  }
  return schema;
}

/**
 * Race `work` against `signal` so stalled Vertex ADC token exchanges or stdio handshakes
 * cannot outlive the workload's deadline or abort signal.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error("aborted"));
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Lazy dynamic `@google/genai` loader (avoids Zod v4 esbuild init-order hazard in provider.mjs). */
async function createDefaultGenAiClient(auth: GeminiGenAiAuth): Promise<GeminiSdkRepositoryClient> {
  const { GoogleGenAI } = await import("@google/genai");
  const client = auth.kind === "api-key"
    ? new GoogleGenAI({ apiKey: auth.apiKey })
    : new GoogleGenAI({ vertexai: true, project: auth.project, location: auth.location });
  return client as unknown as GeminiSdkRepositoryClient;
}

/** Lazy dynamic MCP stdio client connecting to `dist/repository-mcp/server.mjs`. */
const createDefaultMcpClient: GeminiRepositoryMcpFactory = async (
  launch,
  signal,
  closeGraceMs,
): Promise<GeminiRepositoryMcpClient> => {
  const [{ Client }, { StdioClientTransport }] = await untilAborted(
    Promise.all([
      import("@modelcontextprotocol/sdk/client/index.js"),
      import("@modelcontextprotocol/sdk/client/stdio.js"),
    ]),
    signal,
  );
  signal.throwIfAborted();
  const transport = new StdioClientTransport({
    command: launch.mcp.command,
    args: launch.mcp.args,
    ...(Object.keys(launch.mcp.env).length ? { env: launch.mcp.env } : {}),
  });
  const client = new Client({ name: "mission-control-gemini-sdk", version: "1.0.0" });
  const closeTransport = async (): Promise<void> => {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  };
  try {
    await untilAborted(client.connect(transport), signal);
  } catch (error) {
    await closeWithGrace(closeTransport, closeGraceMs);
    throw error;
  }
  return {
    listTools: () => client.listTools() as ReturnType<GeminiRepositoryMcpClient["listTools"]>,
    callTool: (params) => client.callTool(params) as ReturnType<GeminiRepositoryMcpClient["callTool"]>,
    close: closeTransport,
  };
};

/**
 * Acquire an MCP client through one unified lifecycle boundary for both default and injected
 * factories: races startup against `signal`, shares one bounded cleanup promise across
 * concurrent cancellation paths, and bounds in-flight factory cleanup to `closeGraceMs`.
 */
async function acquireMcpClient(
  factory: GeminiRepositoryMcpFactory,
  launch: RepositoryProviderLaunch,
  signal: AbortSignal,
  closeGraceMs: number,
): Promise<GeminiRepositoryMcpClient> {
  signal.throwIfAborted();
  let acquiredClient: GeminiRepositoryMcpClient | undefined;
  let closePromise: Promise<void> | undefined;
  const closeOnce = (client: GeminiRepositoryMcpClient): Promise<void> => {
    closePromise ??= closeWithGrace(() => client.close(), closeGraceMs);
    return closePromise;
  };

  const pending = Promise.resolve()
    .then(() => factory(launch, signal, closeGraceMs))
    .then(async (client) => {
      acquiredClient = client;
      if (signal.aborted) {
        await closeOnce(client);
        throw signal.reason ?? new Error("aborted");
      }
      return client;
    });

  try {
    const client = await untilAborted(pending, signal);
    if (signal.aborted) {
      await closeOnce(client);
      throw signal.reason ?? new Error("aborted");
    }
    return client;
  } catch (error) {
    if (acquiredClient) {
      await closeOnce(acquiredClient);
    } else if (signal.aborted) {
      await closeWithGrace(async () => {
        await pending.catch(() => {});
      }, closeGraceMs);
    }
    throw error;
  }
}

function extractFunctionCalls(response: GeminiSdkGenerateResponse): GeminiSdkFunctionCall[] {
  if (Array.isArray(response.functionCalls) && response.functionCalls.length > 0) {
    return [...response.functionCalls];
  }
  const parts = response.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return [];
  const calls: GeminiSdkFunctionCall[] = [];
  for (const part of parts) {
    if (part.functionCall) calls.push(part.functionCall);
  }
  return calls;
}

function extractResponseText(response: GeminiSdkGenerateResponse): string {
  if (typeof response.text === "string" && response.text.length > 0) {
    return response.text;
  }
  const parts = response.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((part) => !part.thought && typeof part.text === "string")
    .map((part) => part.text!)
    .join("");
}

function parseRetryAfterMs(message: string): number | null {
  const retryDelayJson = /"retryDelay"\s*:\s*"([0-9]+(?:\.[0-9]+)?)s"/i.exec(message);
  if (retryDelayJson) return Math.ceil(Number(retryDelayJson[1]) * 1000);
  const retryHeader = /retry[- ]after[:=\s]+([0-9]+(?:\.[0-9]+)?)\s*(ms|s|seconds?|minutes?|m)?/i.exec(message);
  if (retryHeader) {
    const amount = Number(retryHeader[1]);
    const unit = retryHeader[2]?.toLowerCase() ?? "s";
    return Math.ceil(amount * (unit === "ms" ? 1 : unit.startsWith("m") ? 60_000 : 1000));
  }
  const retryIn = /please retry in\s+([0-9]+(?:\.[0-9]+)?)\s*(ms|s|seconds?|minutes?|m)\b/i.exec(message);
  if (retryIn) {
    const amount = Number(retryIn[1]);
    const unit = retryIn[2]!.toLowerCase();
    return Math.ceil(amount * (unit === "ms" ? 1 : unit.startsWith("m") ? 60_000 : 1000));
  }
  return null;
}

const GEMINI_API_HARD_QUOTA_PATTERN =
  /\b(?:quota exceeded for .*per[- ]?day|GenerateRequestsPerDay|PerDayPerProject|limit:\s*0)\b/i;

const GEMINI_API_CONTEXT_OVERFLOW_PATTERN =
  /\b(?:exceeds? the maximum(?: number of)? tokens?|token count.*exceeds?|context length|too many tokens|request payload size exceeds)\b/i;

const GEMINI_ADC_AUTH_ERROR_PATTERN =
  /\b(?:GOOGLE_APPLICATION_CREDENTIALS|could not load the default credentials|unable to read the credential file|default credentials|invalid_grant|invalid_client|unauthorized_client|invalid credentials|unauthenticated|reauth related error|does not contain a (?:client_email|private_key|refresh_token|client_id|client_secret) field)\b/i;

function classifyGeminiSdkError(
  error: unknown,
  aborted: boolean,
  telemetry: ProviderFailureTelemetry | undefined,
): Error {
  if (aborted) {
    return new ProviderTelemetryError("Gemini SDK repository review aborted", telemetry);
  }
  if (
    error instanceof ProviderFailure ||
    error instanceof RepositoryCapabilityError ||
    error instanceof ProviderTelemetryError
  ) {
    return error;
  }
  const status =
    error && typeof error === "object" && typeof (error as { status?: unknown }).status === "number"
      ? (error as { status: number }).status
      : null;
  const rawMessage = error instanceof Error ? error.message : String(error ?? "unknown error");
  const retryDelayMs = parseRetryAfterMs(rawMessage);
  const resetAt = retryDelayMs && Number.isFinite(retryDelayMs) && retryDelayMs > 0
    ? Date.now() + retryDelayMs
    : null;

  if (status === 401 || status === 403 || (status === null && GEMINI_ADC_AUTH_ERROR_PATTERN.test(rawMessage))) {
    const prefix = status !== null ? `Gemini API ${status}` : "Gemini authentication failed";
    return new ProviderFailure(`${prefix}: ${rawMessage}`, "unauthenticated", "authentication", null, telemetry);
  }
  if (status === 400 && (isPromptOverflow(rawMessage) || GEMINI_API_CONTEXT_OVERFLOW_PATTERN.test(rawMessage))) {
    const suffix = isContextExhaustion(rawMessage) ? "" : " (context_length_exceeded)";
    return new ProviderFailure(
      `Gemini API 400: ${rawMessage}${suffix}`,
      "context_length_exceeded",
      "token_exhausted",
      null,
      telemetry,
    );
  }
  if (status === 429) {
    if (isUsageExhaustion(rawMessage) || GEMINI_API_HARD_QUOTA_PATTERN.test(rawMessage)) {
      return new ProviderFailure(
        `Gemini API 429: ${rawMessage}`,
        "usage_limit_reached",
        "token_exhausted",
        resetAt,
        telemetry,
      );
    }
    return new ProviderFailure(`Gemini API 429: ${rawMessage}`, null, "retryable", resetAt, telemetry);
  }
  if (status === 503 || status === 500 || status === 502 || status === 504) {
    return new ProviderFailure(`Gemini API ${status}: ${rawMessage}`, null, "retryable", resetAt, telemetry);
  }
  if (status !== null && status >= 400 && status < 500) {
    return new ProviderTelemetryError(`Gemini API ${status}: ${rawMessage.slice(0, 240)}`, telemetry);
  }
  return new ProviderFailure(
    `Gemini SDK request failed: ${rawMessage.slice(0, 200)}`,
    null,
    "retryable",
    resetAt,
    telemetry,
  );
}

function toolResultPayload(
  result: Awaited<ReturnType<GeminiRepositoryMcpClient["callTool"]>>,
): Record<string, unknown> {
  const text = (result.content ?? [])
    .filter((entry) => entry.type === "text" && typeof entry.text === "string")
    .map((entry) => entry.text!)
    .join("\n");
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return result.isError ? { error: text } : { result: parsed };
    } catch {
      return result.isError ? { error: text } : { output: text };
    }
  }
  return result.isError ? { error: "Repository tool returned an error" } : { status: "ok" };
}

function parseProviderVerdict(request: PersonaWorkloadRequest, rawText: string): unknown {
  let reply: unknown;
  try {
    reply = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  const parsed = repositoryResultContract(request).providerSchema.safeParse(reply);
  return parsed.success ? parsed.data.result.verdict : undefined;
}

/**
 * Gen AI SDK (`@google/genai`) Local Inspector repository-workload provider.
 *
 * Implements the Phase 1 verified two-stage finalization protocol:
 * 1. Connect via MCP stdio client to `dist/repository-mcp/server.mjs` and assert the exact
 *    8-tool `REPOSITORY_OPERATION_IDS` inventory.
 * 2. Run a bounded agentic tool loop (capped at `budgets.attemptCalls + 3` total turns) with
 *    `tools: [{ functionDeclarations }]` and no `responseJsonSchema`.
 * 3. Run one finalization turn with `responseMimeType: "application/json"`, sanitized
 *    `responseJsonSchema`, and no `tools`.
 * 4. Accumulate canonical 5-field `GeminiWorkloadUsage` across every completed turn, attaching
 *    telemetry on any post-turn failure and attempting bounded MCP teardown in `finally`
 *    (`closeWithGrace`) so `repository-mcp` can flush and publish `audit.jsonl.seal`. Teardown
 *    is bounded rather than unbounded: `LocalPersonaWorkloadExecutor` independently verifies
 *    `audit.jsonl.seal` before accepting a verdict and fails closed as `audit_unavailable` if
 *    cleanup times out or fails.
 */
export async function runGeminiSdkRepositoryWorkload(
  launch: RepositoryProviderLaunch,
  deps: GeminiSdkRepositoryDeps = {},
): Promise<RepositoryProviderResult> {
  const auth = geminiGenAiAuth(launch.env);
  if (!auth) {
    throw new ProviderFailure(GEMINI_SDK_NO_CREDENTIAL, "unauthenticated", "authentication");
  }
  const images = validateLlmImages(launch.request.images);
  const model = launch.request.execution.model.trim();
  const thinkingConfig = geminiSdkThinkingConfig(model, launch.request.execution.effort);
  const outputSchema = sanitizedRepositoryOutputSchema(launch.request);
  const maxTurns = launch.request.budgets.attemptCalls + 3;
  const maxToolTurns = Math.max(1, maxTurns - 1);

  const controller = new AbortController();
  const onAbort = (): void => controller.abort(launch.signal.reason);
  launch.signal.addEventListener("abort", onAbort, { once: true });
  if (launch.signal.aborted) controller.abort(launch.signal.reason);
  const remainingMs = launch.request.deadline - Date.now();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  if (remainingMs <= 0) {
    controller.abort(new Error("deadline"));
  } else {
    deadlineTimer = setTimeout(() => controller.abort(new Error("deadline")), remainingMs);
  }

  const accumulatedUsage: GeminiWorkloadUsage = {
    input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const longContextUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let billableTurnCount = 0;
  let hasRecordedUsage = false;
  let hasMissingUsage = false;
  let lastResponseId: string | undefined;
  let observedTurnModel: string | undefined;
  let hasMixedReturnedModels = false;

  const resolvedActualModel = (): string => observedTurnModel ?? model;
  const resolvedBilling = (): WorkloadBilling =>
    hasRecordedUsage && !hasMissingUsage && !hasMixedReturnedModels ? "api" : "unknown";

  const snapshotUsage = (): Record<string, number> => {
    const totalPromptTokens =
      accumulatedUsage.input_tokens +
      accumulatedUsage.cache_read_input_tokens +
      accumulatedUsage.cache_creation_input_tokens;
    if (billableTurnCount > 1 && totalPromptTokens > GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS) {
      return {
        ...accumulatedUsage,
        long_context_input_tokens: longContextUsage.input_tokens,
        long_context_output_tokens: longContextUsage.output_tokens,
        long_context_cache_read_input_tokens: longContextUsage.cache_read_input_tokens,
        long_context_cache_creation_input_tokens: longContextUsage.cache_creation_input_tokens,
      };
    }
    return { ...accumulatedUsage };
  };

  const recordUsage = (response: GeminiSdkGenerateResponse): void => {
    if (response.responseId?.trim()) {
      lastResponseId = response.responseId.trim();
    }
    const rawModelVersion = response.modelVersion?.trim().replace(/^models\//, "");
    if (rawModelVersion && rawModelVersion.length > 200) {
      hasMixedReturnedModels = true;
    } else {
      const turnModel = rawModelVersion || model;
      if (observedTurnModel !== undefined && observedTurnModel !== turnModel) {
        hasMixedReturnedModels = true;
      }
      observedTurnModel = turnModel;
    }
    if (!response.usageMetadata) {
      hasMissingUsage = true;
      return;
    }
    const split = normalizeGeminiTokenUsage(response.usageMetadata);
    if (!split) {
      hasMissingUsage = true;
      return;
    }
    accumulatedUsage.input_tokens += split.input;
    accumulatedUsage.output_tokens += split.output;
    accumulatedUsage.reasoning_output_tokens += split.reasoningOutput;
    accumulatedUsage.cache_read_input_tokens += split.cacheRead;
    accumulatedUsage.cache_creation_input_tokens += split.cacheWrite;
    billableTurnCount++;
    const turnPromptTokens = split.input + split.cacheRead + split.cacheWrite;
    if (turnPromptTokens > GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS) {
      longContextUsage.input_tokens += split.input;
      longContextUsage.output_tokens += split.output;
      longContextUsage.cache_read_input_tokens += split.cacheRead;
      longContextUsage.cache_creation_input_tokens += split.cacheWrite;
    }
    hasRecordedUsage = true;
  };

  const currentTelemetry = (): ProviderFailureTelemetry | undefined => {
    if (!hasRecordedUsage && !hasMissingUsage) return undefined;
    return {
      ...(hasRecordedUsage ? { usage: snapshotUsage() } : {}),
      actualModel: resolvedActualModel(),
      billing: resolvedBilling(),
    };
  };

  const checkResponseTermination = (response: GeminiSdkGenerateResponse): void => {
    const blockReason = response.promptFeedback?.blockReason;
    if (blockReason) {
      throw new ProviderTelemetryError(
        `Gemini blocked the prompt (${blockReason.slice(0, 60)})`,
        currentTelemetry(),
      );
    }
    const finishReason = response.candidates?.[0]?.finishReason;
    if (finishReason === "MAX_TOKENS") {
      throw new ProviderFailure(
        "Gemini SDK reply was truncated at the output token limit (max_output_tokens)",
        "max_output_tokens",
        "token_exhausted",
        null,
        currentTelemetry(),
      );
    }
    if (finishReason !== undefined && finishReason !== "STOP") {
      throw new ProviderTelemetryError(
        `Gemini SDK reply stopped abnormally (${finishReason.slice(0, 60)})`,
        currentTelemetry(),
      );
    }
    if (
      Array.isArray(response.candidates) &&
      response.candidates.length === 0 &&
      extractFunctionCalls(response).length === 0 &&
      !extractResponseText(response).trim()
    ) {
      throw new ProviderTelemetryError(
        "Gemini SDK returned no candidate",
        currentTelemetry(),
      );
    }
  };

  const closeGraceMs = deps.closeGraceMs ?? DEFAULT_MCP_CLOSE_GRACE_MS;
  let mcpClient: GeminiRepositoryMcpClient | undefined;
  try {
    controller.signal.throwIfAborted();
    const client = await untilAborted(
      Promise.resolve((deps.createClient ?? createDefaultGenAiClient)(auth, launch)),
      controller.signal,
    );
    mcpClient = await acquireMcpClient(
      deps.createMcpClient ?? createDefaultMcpClient,
      launch,
      controller.signal,
      closeGraceMs,
    );

    const listed = await untilAborted(mcpClient.listTools(), controller.signal);
    const seen = new Set<string>();
    for (const tool of listed.tools) {
      if (typeof tool.name !== "string" || !ALLOWED_OPERATIONS.has(tool.name) || seen.has(tool.name)) {
        throw new RepositoryCapabilityError("tool_inventory");
      }
      seen.add(tool.name);
    }
    if (seen.size !== ALLOWED_OPERATIONS.size) {
      throw new RepositoryCapabilityError("tool_inventory");
    }

    const functionDeclarations: GeminiSdkFunctionDeclaration[] = listed.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parametersJsonSchema: sanitizeGeminiJsonSchema(
        tool.inputSchema ?? { type: "object", properties: {} },
      ),
    }));

    const contents: GeminiSdkContent[] = [
      {
        role: "user",
        parts: [
          { text: launch.request.prompt },
          ...images.map((image) => ({
            inlineData: { mimeType: image.mimeType, data: image.data.toString("base64") },
          })),
        ],
      },
    ];

    const callModel = async (config: GeminiSdkGenerateRequest["config"]): Promise<GeminiSdkGenerateResponse> => {
      controller.signal.throwIfAborted();
      let response: GeminiSdkGenerateResponse;
      try {
        response = await untilAborted(
          client.models.generateContent({ model, contents, config }),
          controller.signal,
        );
      } catch (error) {
        if (controller.signal.aborted) {
          // Client-side cancellation prevents receiving usageMetadata for an already-dispatched
          // request that may still incur provider charges.
          hasMissingUsage = true;
        }
        throw classifyGeminiSdkError(error, controller.signal.aborted, currentTelemetry());
      }
      if (controller.signal.aborted) {
        recordUsage(response);
        throw classifyGeminiSdkError(controller.signal.reason, true, currentTelemetry());
      }
      recordUsage(response);
      checkResponseTermination(response);
      return response;
    };

    // Stage 1: bounded agentic repository tool loop without `responseJsonSchema`.
    let toolStageFinished = false;
    for (let turn = 0; turn < maxToolTurns; turn++) {
      const response = await callModel({
        abortSignal: controller.signal,
        systemInstruction: STAGE_1_SYSTEM_INSTRUCTION,
        tools: [{ functionDeclarations }],
        ...(thinkingConfig ? { thinkingConfig } : {}),
      });

      const functionCalls = extractFunctionCalls(response);
      if (functionCalls.length === 0) {
        const text = extractResponseText(response);
        if (!text.trim()) {
          throw new ProviderTelemetryError(
            "Gemini SDK returned an empty response before finalization",
            currentTelemetry(),
          );
        }
        const modelContent = response.candidates?.[0]?.content;
        if (modelContent?.parts && modelContent.parts.length > 0) {
          contents.push({ role: modelContent.role ?? "model", parts: modelContent.parts });
        } else {
          contents.push({ role: "model", parts: [{ text }] });
        }
        toolStageFinished = true;
        break;
      }

      const modelContent = response.candidates?.[0]?.content;
      contents.push(
        modelContent?.parts && modelContent.parts.length > 0
          ? { role: modelContent.role ?? "model", parts: modelContent.parts }
          : { role: "model", parts: functionCalls.map((fc) => ({ functionCall: fc })) },
      );

      const responseParts: GeminiSdkPart[] = [];
      for (const call of functionCalls) {
        controller.signal.throwIfAborted();
        const toolName = typeof call.name === "string" ? call.name : "";
        if (!ALLOWED_OPERATIONS.has(toolName)) {
          responseParts.push({
            functionResponse: {
              name: toolName || "unknown",
              ...(call.id ? { id: call.id } : {}),
              response: {
                error: "Unknown or disallowed tool. Only the eight read-only repository tools are permitted.",
              },
            },
          });
          continue;
        }
        const rawArgs =
          call.args && typeof call.args === "object" && !Array.isArray(call.args)
            ? call.args
            : {};
        try {
          const toolResult = await untilAborted(
            mcpClient.callTool({ name: toolName, arguments: rawArgs }),
            controller.signal,
          );
          responseParts.push({
            functionResponse: {
              name: toolName,
              ...(call.id ? { id: call.id } : {}),
              response: toolResultPayload(toolResult),
            },
          });
        } catch (toolError) {
          if (controller.signal.aborted) throw toolError;
          responseParts.push({
            functionResponse: {
              name: toolName,
              ...(call.id ? { id: call.id } : {}),
              response: {
                error: toolError instanceof Error ? toolError.message.slice(0, 240) : "Repository tool call failed",
              },
            },
          });
        }
      }
      contents.push({ role: "user", parts: responseParts });
    }

    if (!toolStageFinished) {
      throw new ProviderFailure(
        `Gemini SDK repository review reached its turn limit (${maxTurns} turns) before returning a verdict`,
        null,
        "turn_limit",
        null,
        currentTelemetry(),
      );
    }

    // Stage 2: schema-enforced finalization turn with `responseJsonSchema` and no tools.
    contents.push({
      role: "user",
      parts: [{ text: STAGE_2_FINALIZE_PROMPT }],
    });
    const finalResponse = await callModel({
      abortSignal: controller.signal,
      responseMimeType: "application/json",
      responseJsonSchema: outputSchema,
      ...(thinkingConfig ? { thinkingConfig } : {}),
    });

    const finalText = extractResponseText(finalResponse);
    return {
      verdict: parseProviderVerdict(launch.request, finalText),
      usage: hasRecordedUsage ? snapshotUsage() : {},
      providerRunId: lastResponseId ?? randomUUID(),
      actualModel: resolvedActualModel(),
      billing: resolvedBilling(),
    };
  } catch (error) {
    throw classifyGeminiSdkError(error, controller.signal.aborted, currentTelemetry());
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    launch.signal.removeEventListener("abort", onAbort);
    if (mcpClient) {
      await closeWithGrace(() => mcpClient!.close(), closeGraceMs);
    }
  }
}
