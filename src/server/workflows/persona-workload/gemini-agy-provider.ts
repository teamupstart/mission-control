import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS, normalizeAgyPromptUsage } from "@shared/gemini-pricing.ts";
import { normalizeHarnessModelSelection } from "@shared/harness-capabilities.ts";
import {
  REPOSITORY_OPERATION_IDS,
  repositoryResultContract,
  type GeminiWorkloadUsage,
  type PersonaWorkloadRequest,
  type ProviderAuthFailureKind,
  type WorkloadBilling,
} from "@shared/repository-access.ts";
import { AgyVersionError, requireAgyVersion } from "../../agy/version.ts";
import { AppServerClient, AppServerError, type AppServerTransport } from "../../harness/codex/app-server/client.ts";
import type { RequestId } from "../../harness/codex/app-server/protocol.ts";
import { readFrames } from "../../harness/codex/sdk-deps.ts";
import { ACP_PROTOCOL_VERSION, type AcpAntigravityTier } from "../../harness/gemini/acp-protocol.ts";
import {
  GEMINI_INTERACTIVE_PROMPT_REMEDY,
  GeminiInteractivePromptError,
  isAgyQuotaRefusal,
  isGeminiUnsupportedAccountText,
  redactGeminiDetail,
} from "../../harness/gemini/auth-diagnosis.ts";
import { agyBilling, agyLoginBilling } from "../../harness/gemini/pricing.ts";
import {
  AGY_HEADLESS_ARGS,
  AGY_HEADLESS_CLIENT_CAPABILITIES,
  AGY_HEADLESS_MODE,
  agyConfigOptions,
  agyCurrentModelId,
  agyMcpCall,
  agyOfferedModels,
  agyReplyText,
  agyThoughtLevel,
  allowOncePermission,
  appendAgyTurnChunk,
  asAgyRecord,
  parseAgyQuotaResetAt,
  refusePermission,
  type AgyTurnText,
} from "../../llm/gemini-agy-acp-helpers.ts";
import { providerJsonSchema } from "../../llm/json-schema.ts";
import {
  isContextExhaustion,
  isPromptOverflow,
  isProviderCapacityMessage,
  isUsageExhaustion,
  ProviderFailure,
  type ProviderFailureTelemetry,
} from "../../llm/provider-failure.ts";
import { processLifetime } from "../../platform/process-lifetime.ts";
import { AGY_PROBE_TIMEOUT_MS } from "../../setup/agy.ts";
import type { RunResult } from "../../util/exec.ts";
import { workflowLog } from "../log.ts";
import {
  ProviderTelemetryError,
  RepositoryCapabilityError,
  type RepositoryProviderLaunch,
  type RepositoryProviderResult,
} from "./contracts.ts";

const GROUPS = process.platform !== "win32";
const ALLOWED_OPERATIONS = new Set<string>(REPOSITORY_OPERATION_IDS);
const DEFAULT_CLOSE_GRACE_MS = 3_000;
const ABORT_CLOSE_GRACE_MS = 1_000;
const DEFAULT_SESSION_CLOSE_WAIT_MS = 2_000;
const ABORT_SESSION_CLOSE_WAIT_MS = 500;
const EXIT_DRAIN_MS = 500;
const DEFAULT_REPAIR_MIN_REMAINING_MS = 15_000;
const MAX_SCHEMA_ERROR_ISSUES = 8;
const MAX_UNEXPECTED_BUILTIN_LOGS = 8;

const AGY_QUOTA_REFUSAL_TEXT = /\bindividual quota reached\b/i;
const AGY_QUOTA_ERROR_TEXT = /\b(?:individual )?quota (?:reached|exceeded)\b/i;
const AGY_AUTH_ERROR_TEXT =
  /\b(?:authentication required|not (?:signed|logged) in|please (?:sign|log) ?in|unauthenticated|api key (?:not valid|is missing|missing)|api_key_invalid|invalid api key)\b/i;

const STRIPPED_CHILD_ENV_KEYS = [
  "MISSION_AGY_GEMINI_DIR",
  "MISSION_GEMINI_LOCAL_INSPECTOR_TEST",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
] as const;

const AGY_INSPECTOR_SYSTEM_PROMPT = [
  "You are running a read-only Local Inspector repository review.",
  "Inspect the submitted repository strictly through the `repository` MCP server tools (`read`, `search`, `glob`, `git_status`, `git_diff`, `git_show`, `git_log`, `git_blame`).",
  "Do not access local files outside the workspace, run shell commands, or invoke non-repository tools.",
  "After completing all required repository tool queries, respond in your final message with ONLY one raw JSON object matching the required output schema, with no surrounding prose or markdown.",
].join(" ");

const cachedOutputSchemas = new WeakMap<object, Record<string, unknown>>();

function outputSchemaFor(request: PersonaWorkloadRequest): Record<string, unknown> {
  const { providerSchema } = repositoryResultContract(request);
  let schema = cachedOutputSchemas.get(providerSchema);
  if (!schema) {
    schema = providerJsonSchema(providerSchema) as Record<string, unknown>;
    cachedOutputSchemas.set(providerSchema, schema);
  }
  return schema;
}

export interface GeminiAgyRepositoryDeps {
  /** Minimum milliseconds remaining before `request.deadline` required to attempt a repair turn. */
  repairMinRemainingMs?: number;
  /** Grace period waiting for `agy` to exit cleanly after `session/close` + stdin EOF. */
  closeGraceMs?: number;
  /** Maximum wait for `session/close` acknowledgement before closing stdin. */
  sessionCloseWaitMs?: number;
  /** Override `Date.now` for deterministic `Resets in` parsing tests. */
  now?: () => number;
}

export { parseAgyQuotaResetAt };

/**
 * Extract a single JSON object from an `agy acp` final reply.
 *
 * Accepts raw JSON or one unambiguous outermost fenced JSON block with no surrounding prose.
 */
export function extractAgyJsonReply(
  rawText: string,
): { ok: true; value: unknown } | { ok: false; reason: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, reason: "empty final message" };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, value: parsed };
    }
    return { ok: false, reason: "final JSON value must be an object" };
  } catch {
    // Fall through to strict single outermost fenced JSON block check.
  }
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (fenced) {
    try {
      const parsed: unknown = JSON.parse(fenced[1]!.trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
      return { ok: false, reason: "fenced JSON value must be an object" };
    } catch {
      return { ok: false, reason: "fenced block did not contain valid JSON" };
    }
  }
  return { ok: false, reason: "final message was not a single raw JSON object" };
}

function validateAgyVerdict(
  request: PersonaWorkloadRequest,
  rawText: string,
): { ok: true; verdict: unknown } | { ok: false; errorSummary: string } {
  const extracted = extractAgyJsonReply(rawText);
  if (!extracted.ok) return { ok: false, errorSummary: extracted.reason };
  const parsed = repositoryResultContract(request).providerSchema.safeParse(extracted.value);
  if (parsed.success) return { ok: true, verdict: parsed.data.result.verdict };
  const issues = parsed.error.issues;
  const paths = issues
    .slice(0, MAX_SCHEMA_ERROR_ISSUES)
    .map((issue) => `${issue.path.map(String).join(".") || "(root)"} (${issue.code})`);
  const more = issues.length > MAX_SCHEMA_ERROR_ISSUES
    ? ` and ${issues.length - MAX_SCHEMA_ERROR_ISSUES} more`
    : "";
  return {
    ok: false,
    errorSummary: `schema mismatch at ${paths.join(", ")}${more}`,
  };
}

function buildAgyPrompt(request: PersonaWorkloadRequest, schema: Record<string, unknown>): string {
  const { kind } = repositoryResultContract(request);
  return [
    request.prompt,
    "",
    "---",
    "OUTPUT CONTRACT (STRICT JSON ONLY):",
    `After inspecting the repository using the \`repository\` MCP server tools, your final message MUST be a single raw JSON object matching \`{ "result": { "kind": "${kind}", "verdict": ... } }\` and conforming to this JSON Schema:`,
    JSON.stringify(schema),
    "Return ONLY the raw JSON object with no surrounding prose or markdown.",
  ].join("\n");
}

function buildAgyRepairPrompt(errorSummary: string): string {
  return [
    "Your previous final message did not match the required JSON output schema.",
    `Validation errors: ${errorSummary}.`,
    "Do not call any tools.",
    "Return ONLY one corrected raw JSON object matching the exact schema provided earlier, with no surrounding prose or markdown fences.",
  ].join("\n");
}

function rawRpcDetail(error: AppServerError): string {
  const data = asAgyRecord(error.data);
  const details = typeof data?.details === "string" ? data.details.trim() : "";
  const message = error.message.trim();
  if (details && message) {
    if (details.toLowerCase().includes(message.toLowerCase())) return details;
    if (message.toLowerCase().includes(details.toLowerCase())) return message;
    return `${message}: ${details}`;
  }
  return details || message;
}

function withAuthFailureKind(
  telemetry: ProviderFailureTelemetry | undefined,
  authFailureKind: ProviderAuthFailureKind,
): ProviderFailureTelemetry {
  return { ...telemetry, authFailureKind };
}

function classifyAgyRpcFailure(
  error: AppServerError,
  during: string,
  telemetry: ProviderFailureTelemetry | undefined,
  now: number,
): Error {
  const raw = rawRpcDetail(error);
  const detail = redactGeminiDetail(raw);
  if (isPromptOverflow(raw)) {
    const suffix = isContextExhaustion(detail) ? "" : " (context_length_exceeded)";
    return new ProviderFailure(
      `agy ${during}: ${detail}${suffix}`,
      "context_length_exceeded",
      "token_exhausted",
      null,
      telemetry,
    );
  }
  if (isGeminiUnsupportedAccountText(raw)) {
    return new ProviderFailure(
      `agy ${during}: ${detail}`,
      "unauthenticated",
      "authentication",
      null,
      withAuthFailureKind(telemetry, "unsupported-account"),
    );
  }
  if (AGY_AUTH_ERROR_TEXT.test(raw)) {
    return new ProviderFailure(
      `agy ${during}: ${detail}`,
      "unauthenticated",
      "authentication",
      null,
      withAuthFailureKind(telemetry, "signed-out"),
    );
  }
  if (AGY_QUOTA_ERROR_TEXT.test(raw) || isUsageExhaustion(raw)) {
    const resetAt = parseAgyQuotaResetAt(raw, now);
    return new ProviderFailure(
      `agy ${during}: ${detail}`,
      "usage_limit_reached",
      "token_exhausted",
      resetAt,
      telemetry,
    );
  }
  if (
    error.code === 429 ||
    error.code === 503 ||
    /\bresource_exhausted\b/i.test(raw) ||
    isProviderCapacityMessage(raw)
  ) {
    const resetAt = parseAgyQuotaResetAt(raw, now);
    return new ProviderFailure(`agy ${during}: ${detail}`, null, "retryable", resetAt, telemetry);
  }
  if (error.code === -32000) {
    return new ProviderFailure(
      `agy ${during}: ${detail}`,
      "unauthenticated",
      "authentication",
      null,
      withAuthFailureKind(telemetry, "signed-out"),
    );
  }
  if (error.code === -32602 || error.code === -32601 || error.code === -32700) {
    return new ProviderTelemetryError(`agy refused ${during}: ${detail || `error ${error.code}`}`, telemetry);
  }
  return new ProviderFailure(`agy ${during}: ${detail || `error ${error.code}`}`, null, "retryable", null, telemetry);
}

function runAgyExec(
  executable: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<RunResult> {
  return new Promise((resolveRun) => {
    execFile(
      executable,
      args,
      {
        cwd,
        env,
        signal,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024,
        encoding: "utf8",
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: unknown }).code === "number"
            ? ((err as { code: number }).code as number)
            : err
              ? 1
              : 0;
        const overflowed =
          !!err &&
          ((err as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
            /maxBuffer length exceeded/i.test(err.message));
        const timedOut = Boolean(err?.killed && !signal?.aborted);
        const outcomeUnknown = Boolean(err?.killed || err?.signal);
        resolveRun({
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
          code: outcomeUnknown ? null : code,
          outcomeUnknown,
          overflowed,
          ...(timedOut ? { timedOut: true, timeoutMs } : {}),
          ...(err?.signal ? { signal: err.signal } : {}),
        });
      },
    );
  });
}

function isAllowedInternalMcpSchemaRead(update: Record<string, unknown>, geminiDir: string): boolean {
  if (update.name !== "read_file") return false;
  const schemaRoot = `${resolve(geminiDir, "antigravity-cli", "mcp", "repository")}${sep}`;
  const args = asAgyRecord(update.args) ?? asAgyRecord(update.rawInput);
  const candidates: string[] = [];
  if (typeof args?.Path === "string") candidates.push(args.Path);
  if (typeof args?.path === "string") candidates.push(args.path);
  if (Array.isArray(update.locations)) {
    for (const loc of update.locations) {
      const path = asAgyRecord(loc)?.path;
      if (typeof path === "string") candidates.push(path);
    }
  }
  return candidates.length > 0 && candidates.every((candidate) => {
    const resolved = resolve(candidate);
    return resolved.startsWith(schemaRoot) && resolved.endsWith(".json");
  });
}

function killAgyTree(child: ChildProcess): void {
  if (GROUPS) processLifetime.killTree(child);
  else child.kill("SIGKILL");
}

function exitedWithin(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => resolveExit(false), ms);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit(true);
    });
  });
}

function boundedWait(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<void>((resolveWait) => {
    timer = setTimeout(resolveWait, Math.max(1, ms));
    timer.unref?.();
  });
  return Promise.race([work.then(() => {}), expiry]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolveWork, rejectWork) => {
    const onAbort = (): void => rejectWork(signal.reason ?? new Error("aborted"));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolveWork(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectWork(error);
      },
    );
  });
}

/**
 * Antigravity CLI (`headless` / `agy acp --disable-telemetry`) Gemini Local Inspector provider.
 *
 * Implements D5 (account-default model fallback with `actualModel` attribution), D6 (best-effort
 * ACP permission denial: empty `cwd`, private `--gemini-dir`, disabled client `fs`/`terminal`,
 * `default` mode, approving only `repository` MCP `session/request_permission` asks and logging
 * any unexpected completed non-repository built-in tool calls), D7 (prompt-embedded schema +
 * strict JSON extraction + at most one bounded in-session repair turn), and D8 (strict
 * quota-vs-capacity split + canonical 5-field `GeminiWorkloadUsage` with fail-closed billing
 * across completed and failed multi-turn runs).
 */
export async function runGeminiAgyRepositoryWorkload(
  launch: RepositoryProviderLaunch,
  deps: GeminiAgyRepositoryDeps = {},
): Promise<RepositoryProviderResult> {
  if (launch.request.images.length > 0) {
    throw new Error(
      "The Gemini headless transport (Antigravity CLI) cannot attach images. Switch the Gemini transport to sdk in Settings > Models to send image evidence.",
    );
  }
  const executable = launch.binary?.trim();
  if (!executable) {
    throw new RepositoryCapabilityError("missing_binary");
  }

  const now = deps.now ?? (() => Date.now());
  const repairMinRemainingMs = deps.repairMinRemainingMs ?? DEFAULT_REPAIR_MIN_REMAINING_MS;
  const closeGraceMs = deps.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  const sessionCloseWaitMs = deps.sessionCloseWaitMs ?? DEFAULT_SESSION_CLOSE_WAIT_MS;

  const controller = new AbortController();
  const onAbort = (): void => controller.abort(launch.signal.reason ?? new Error("aborted"));
  launch.signal.addEventListener("abort", onAbort, { once: true });
  if (launch.signal.aborted) controller.abort(launch.signal.reason ?? new Error("aborted"));
  const remainingMs = launch.request.deadline - now();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  if (remainingMs <= 0) {
    controller.abort(new Error("deadline"));
  } else {
    deadlineTimer = setTimeout(() => controller.abort(new Error("deadline")), remainingMs);
    deadlineTimer.unref?.();
  }

  const childEnv: Record<string, string> = { ...launch.env };
  const inheritedGeminiDir = childEnv.MISSION_AGY_GEMINI_DIR?.trim() || "";
  for (const key of STRIPPED_CHILD_ENV_KEYS) delete childEnv[key];

  let geminiDir = inheritedGeminiDir;
  let ownsGeminiDir = false;
  let child: ChildProcess | undefined;
  let client: AppServerClient | undefined;
  let sessionId = "";
  let inPrompt = false;
  let inRepairTurn = false;
  let killedByUs = false;
  let actualModel: string | undefined;
  let billing: WorkloadBilling = "unknown";
  let hasRecordedUsage = false;
  let hasMissingUsage = false;
  let billableTurnCount = 0;
  let unexpectedBuiltinLogs = 0;

  const resolvedBilling = (): WorkloadBilling => {
    // D8 fail-closed billing: never label metered API runs as priced when any completed
    // billable turn omitted usage metadata, which would otherwise record $0 or an understated
    // known cost. Explicit quota refusals exit before marking `hasMissingUsage`.
    if (billing === "api" && (!hasRecordedUsage || hasMissingUsage)) return "unknown";
    return billing;
  };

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

  const currentTelemetry = (): ProviderFailureTelemetry | undefined => {
    if (!hasRecordedUsage) return undefined;
    return {
      usage: snapshotUsage(),
      ...(actualModel ? { actualModel } : {}),
      billing: resolvedBilling(),
    };
  };

  const onSessionAbort = (): void => {
    if (client && sessionId && inPrompt) {
      try {
        client.notify("session/cancel", { sessionId });
      } catch {
        // Best-effort cancel notification during abort/deadline.
      }
    }
  };
  controller.signal.addEventListener("abort", onSessionAbort, { once: true });

  try {
    controller.signal.throwIfAborted();
    try {
      await requireAgyVersion(executable, controller.signal, {
        readVersion: (bin, abort) =>
          runAgyExec(bin, ["--version"], launch.cwd, childEnv, abort, AGY_PROBE_TIMEOUT_MS),
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ProviderTelemetryError("Gemini headless repository review aborted", currentTelemetry());
      }
      if (error instanceof AgyVersionError) {
        throw new RepositoryCapabilityError("unverified_build");
      }
      throw error;
    }
    controller.signal.throwIfAborted();

    if (geminiDir) {
      mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
    } else {
      geminiDir = mkdtempSync(join(tmpdir(), "mission-agy-gemini-dir-"));
      ownsGeminiDir = true;
    }

    child = spawn(executable, [...AGY_HEADLESS_ARGS, "--gemini-dir", geminiDir], {
      ...(GROUPS ? processLifetime.treeRootOptions : {}),
      cwd: launch.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const proc = child;
    const transportFailure: { error: Error | null } = { error: null };
    const failTransport = (error: Error): void => {
      transportFailure.error ??= error;
      proc.stdout?.destroy(transportFailure.error);
    };
    proc.on("error", failTransport);
    proc.stdin?.on("error", () => {});
    // Drain stderr without letting arbitrary CLI output reach verdicts or diagnostics.
    let launching = true;
    let startupStderr = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (launching && startupStderr.length < 2048) {
        startupStderr += chunk.subarray(0, 2048 - startupStderr.length).toString("utf8");
      }
    });

    const childExited = new Promise<void>((resolveExit) => {
      proc.once("exit", () => resolveExit());
    });

    async function* frames(): AsyncGenerator<unknown> {
      const unframed = (): void => {
        if (launching) throw new GeminiInteractivePromptError();
      };
      try {
        for await (const frame of readFrames(
          proc,
          transportFailure,
          undefined,
          (mib) => `agy sent one message longer than ${mib} MiB`,
          unframed,
        )) {
          launching = false;
          startupStderr = "";
          yield frame;
        }
      } catch (error) {
        transportFailure.error ??= error instanceof Error ? error : new Error(String(error));
        throw error;
      }
    }

    const transport: AppServerTransport = {
      pid: proc.pid ?? null,
      send(frame) {
        if (!proc.stdin || proc.stdin.destroyed) throw new Error("agy has closed its input");
        proc.stdin.write(`${JSON.stringify(frame)}\n`);
      },
      frames: frames(),
      async close() {
        proc.stdin?.end();
      },
    };

    let currentTurn: AgyTurnText = { messages: [] };
    let latestConfigOptions: Record<string, unknown>[] = [];
    const rpcClient = new AppServerClient(
      transport,
      {
        request(method: string, id: RequestId, params: unknown) {
          if (method === "session/request_permission") {
            const record = asAgyRecord(params);
            const toolCall = asAgyRecord(record?.toolCall);
            const mcp = toolCall ? agyMcpCall(toolCall as Parameters<typeof agyMcpCall>[0]) : null;
            const allowed =
              !inRepairTurn &&
              mcp !== null &&
              mcp.server === "repository" &&
              ALLOWED_OPERATIONS.has(mcp.tool);
            rpcClient.respond(id, allowed ? allowOncePermission(params) : refusePermission(params));
            return;
          }
          rpcClient.respondError(
            id,
            -32601,
            "Mission Control's Local Inspector grants agy no client capabilities",
          );
        },
        notification(method: string, params: unknown) {
          if (method !== "session/update") return;
          const body = asAgyRecord(params);
          if (sessionId && body?.sessionId !== sessionId) return;
          const update = asAgyRecord(body?.update);
          if (!update) return;
          if (update.sessionUpdate === "agent_message_chunk") {
            appendAgyTurnChunk(currentTurn, update);
          } else if (
            update.sessionUpdate === "config_option_update" &&
            Array.isArray(update.configOptions)
          ) {
            latestConfigOptions = agyConfigOptions(update);
          } else if (
            (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
            update.status === "completed"
          ) {
            const mcp = agyMcpCall(update as Parameters<typeof agyMcpCall>[0]);
            const isExpectedRepoCall =
              mcp !== null && mcp.server === "repository" && ALLOWED_OPERATIONS.has(mcp.tool);
            if (!isExpectedRepoCall && !isAllowedInternalMcpSchemaRead(update, geminiDir)) {
              if (unexpectedBuiltinLogs < MAX_UNEXPECTED_BUILTIN_LOGS) {
                unexpectedBuiltinLogs++;
                const toolName = typeof update.name === "string" ? update.name : String(update.kind ?? "unknown");
                workflowLog("warn", {
                  event: "local_inspector_unexpected_builtin_tool",
                  call: launch.request.workloadId,
                  runner: "gemini",
                  message: `Observed completed non-repository tool call: ${toolName}`,
                });
              }
            }
          }
        },
      },
      "agy",
    );
    client = rpcClient;

    const pumpPromise = rpcClient.pump().catch((error: unknown) => {
      transportFailure.error ??= error instanceof Error ? error : new Error(String(error));
    });

    const exitDescription = (): string => {
      if (killedByUs) return "on shutdown";
      return String(proc.signalCode ?? proc.exitCode ?? "unexpectedly");
    };

    const step = async <R>(method: string, params: unknown, during: string): Promise<R> => {
      controller.signal.throwIfAborted();
      let exitTimer: ReturnType<typeof setTimeout> | undefined;
      const onChildExit = childExited.then(
        () =>
          new Promise<never>((_, rejectExit) => {
            exitTimer = setTimeout(() => {
              rejectExit(new Error(`agy exited ${exitDescription()} during ${during}`));
            }, EXIT_DRAIN_MS);
            exitTimer.unref?.();
          }),
      );
      try {
        return await untilAborted(
          Promise.race([rpcClient.request<R>(method, params), onChildExit]),
          controller.signal,
        );
      } catch (error) {
        if (controller.signal.aborted) {
          if (inPrompt) {
            // Client-side cancellation or deadline expiry prevents receiving ACP usage for an
            // already-dispatched prompt that may still incur metered provider charges.
            hasMissingUsage = true;
          }
          throw new ProviderTelemetryError("Gemini headless repository review aborted", currentTelemetry());
        }
        if (transportFailure.error instanceof GeminiInteractivePromptError) {
          throw new ProviderFailure(
            GEMINI_INTERACTIVE_PROMPT_REMEDY,
            "unauthenticated",
            "authentication",
            null,
            withAuthFailureKind(currentTelemetry(), "interactive-prompt"),
          );
        }
        if (error instanceof AppServerError) {
          throw classifyAgyRpcFailure(error, during, currentTelemetry(), now());
        }
        if (rpcClient.ended || proc.exitCode !== null || proc.signalCode !== null) {
          await exitedWithin(proc, EXIT_DRAIN_MS);
          await boundedWait(pumpPromise, 100);
          if (transportFailure.error instanceof GeminiInteractivePromptError) {
            throw new ProviderFailure(
              GEMINI_INTERACTIVE_PROMPT_REMEDY,
              "unauthenticated",
              "authentication",
              null,
              withAuthFailureKind(currentTelemetry(), "interactive-prompt"),
            );
          }
          if (inPrompt) {
            hasMissingUsage = true;
          }
          if (launching && proc.exitCode !== null && proc.exitCode !== 0) {
            const missing = proc.exitCode === 127 || /no such file|not found|bad interpreter/i.test(startupStderr);
            throw new ProviderTelemetryError(
              `Could not start the Antigravity CLI executable: ${missing ? "executable or interpreter not found" : `it exited with status ${proc.exitCode}`}`,
              currentTelemetry(),
            );
          }
          throw new ProviderFailure(
            `agy exited ${exitDescription()} during ${during}`,
            null,
            "retryable",
            null,
            currentTelemetry(),
          );
        }
        throw error;
      } finally {
        if (exitTimer) clearTimeout(exitTimer);
      }
    };

    await step(
      "initialize",
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: AGY_HEADLESS_CLIENT_CAPABILITIES,
        clientInfo: { name: "mission-control-local-inspector", version: "1" },
      },
      "initialize",
    );

    const session = asAgyRecord(
      await step<unknown>(
        "session/new",
        {
          cwd: launch.cwd,
          mcpServers: [
            {
              name: "repository",
              command: launch.mcp.command,
              args: [...launch.mcp.args],
              env: Object.entries(launch.mcp.env).map(([name, value]) => ({ name, value })),
            },
          ],
          _meta: {
            antigravity: {
              systemPrompt: { append: AGY_INSPECTOR_SYSTEM_PROMPT },
            },
          },
        },
        "session/new",
      ),
    ) ?? {};

    if (typeof session.sessionId !== "string" || !session.sessionId) {
      throw new ProviderTelemetryError("agy opened no session", currentTelemetry());
    }
    sessionId = session.sessionId;
    latestConfigOptions = agyConfigOptions(session);

    // D8: classify billing from `_meta.antigravity.tier`, falling back to `agy login --status`
    // only when `tier` is omitted (which `agy` does for API-key and ADC paid methods).
    const tier = asAgyRecord(asAgyRecord(session._meta)?.antigravity)?.tier as AcpAntigravityTier | undefined;
    billing = await agyBilling(tier, async () => {
      if (controller.signal.aborted) return "unknown";
      return agyLoginBilling(
        await runAgyExec(
          executable,
          ["login", "--status"],
          launch.cwd,
          childEnv,
          controller.signal,
          AGY_PROBE_TIMEOUT_MS,
        ),
      );
    });

    // D6: assert `default` ACP mode for best-effort permission gating on tool calls.
    const modes = asAgyRecord(session.modes);
    if (modes?.currentModeId !== AGY_HEADLESS_MODE) {
      await step("session/set_mode", { sessionId, modeId: AGY_HEADLESS_MODE }, "session/set_mode");
    }

    // D5: match configured model against offered models, or fall back to account default.
    const openedModelId = agyCurrentModelId(session);
    actualModel = openedModelId ?? undefined;
    const available = agyOfferedModels(session);
    const configuredModel = launch.request.execution.model.trim();
    const configuredEffort = launch.request.execution.effort ?? null;
    const normalized = normalizeHarnessModelSelection("gemini", configuredModel, configuredEffort);
    const requestedModel =
      normalized.model && available.has(normalized.model)
        ? normalized.model
        : available.has(configuredModel)
          ? configuredModel
          : null;

    if (requestedModel) {
      const switched = asAgyRecord(
        await step<unknown>(
          "session/set_model",
          { sessionId, modelId: requestedModel },
          "session/set_model",
        ),
      );
      if (Array.isArray(switched?.configOptions)) {
        latestConfigOptions = agyConfigOptions(switched);
      }
      actualModel = requestedModel;
    } else if (!actualModel) {
      // Never fabricate an unavailable configured model as actualModel; fail closed unpriced
      // when metered billing cannot establish which model agy actually executed.
      if (billing === "api") billing = "unknown";
      workflowLog("warn", {
        event: "local_inspector_model_fallback",
        call: launch.request.workloadId,
        runner: "gemini",
        model: configuredModel,
        message: `Configured model ${configuredModel} is not offered by agy and no active default model was reported; failing closed unpriced`,
      });
    } else if (actualModel !== configuredModel || available.size > 0) {
      workflowLog("warn", {
        event: "local_inspector_model_fallback",
        call: launch.request.workloadId,
        runner: "gemini",
        model: actualModel,
        message: `Configured model ${configuredModel} is not offered by agy; using ${actualModel}`,
      });
    }

    const effectiveEffort = requestedModel ? normalized.effort : configuredEffort;
    const level = actualModel
      ? agyThoughtLevel(latestConfigOptions, actualModel, requestedModel !== null, {
          effort: effectiveEffort,
        })
      : null;
    if (level) {
      await step(
        "session/set_config_option",
        { sessionId, configId: "thought_level", value: level },
        "session/set_config_option",
      );
    }

    const sendPromptTurn = async (promptText: string): Promise<{ text: string }> => {
      controller.signal.throwIfAborted();
      currentTurn = { messages: [] };
      inPrompt = true;
      let answer: Record<string, unknown>;
      try {
        answer = asAgyRecord(
          await step<unknown>(
            "session/prompt",
            {
              sessionId,
              prompt: [{ type: "text", text: promptText }],
            },
            "session/prompt",
          ),
        ) ?? {};
      } finally {
        inPrompt = false;
      }

      const split = normalizeAgyPromptUsage(answer.usage);
      const text = agyReplyText(currentTurn);
      const stop = typeof answer.stopReason === "string" ? answer.stopReason : "";

      // D8: agy streams individual quota exhaustion as an end_turn reply with no usage.
      // Classify before recording `hasMissingUsage` so a Turn 2 quota refusal preserves Turn 1's
      // confirmed metered `"api"` billing rather than downgrading it to `"unknown"`.
      if (!split && (isAgyQuotaRefusal(text) || AGY_QUOTA_REFUSAL_TEXT.test(text))) {
        const resetAt = parseAgyQuotaResetAt(text, now());
        throw new ProviderFailure(
          `agy: ${redactGeminiDetail(text)}`,
          "usage_limit_reached",
          "token_exhausted",
          resetAt,
          currentTelemetry(),
        );
      }

      if (split) {
        billableTurnCount++;
        accumulatedUsage.input_tokens += split.input;
        accumulatedUsage.output_tokens += split.output;
        accumulatedUsage.reasoning_output_tokens += split.reasoningOutput;
        accumulatedUsage.cache_read_input_tokens += split.cacheRead;
        accumulatedUsage.cache_creation_input_tokens += split.cacheWrite;
        const turnPromptTokens = split.input + split.cacheRead + split.cacheWrite;
        if (turnPromptTokens > GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS) {
          longContextUsage.input_tokens += split.input;
          longContextUsage.output_tokens += split.output;
          longContextUsage.cache_read_input_tokens += split.cacheRead;
          longContextUsage.cache_creation_input_tokens += split.cacheWrite;
        }
        hasRecordedUsage = true;
      } else {
        hasMissingUsage = true;
      }
      if (stop === "max_tokens") {
        throw new ProviderFailure(
          "agy ended the turn at its output token limit (max_output_tokens)",
          "max_output_tokens",
          "token_exhausted",
          null,
          currentTelemetry(),
        );
      }
      if (stop === "max_turn_requests") {
        throw new ProviderFailure(
          "agy ended the turn at its request limit",
          null,
          "turn_limit",
          null,
          currentTelemetry(),
        );
      }
      if (stop === "refusal" || stop === "cancelled") {
        throw new ProviderTelemetryError(
          `agy ended the turn without an answer (${stop})`,
          currentTelemetry(),
        );
      }
      return { text };
    };

    const schema = outputSchemaFor(launch.request);
    const turn1 = await sendPromptTurn(buildAgyPrompt(launch.request, schema));
    let validated = validateAgyVerdict(launch.request, turn1.text);

    // D7: at most one bounded in-session repair turn within the same deadline, denying all ACP
    // `session/request_permission` asks during repair (best-effort; unexpected built-in tool
    // completions are still logged via `session/update`).
    if (
      !validated.ok &&
      !controller.signal.aborted &&
      launch.request.deadline - now() > repairMinRemainingMs
    ) {
      inRepairTurn = true;
      const turn2 = await sendPromptTurn(buildAgyRepairPrompt(validated.errorSummary));
      validated = validateAgyVerdict(launch.request, turn2.text);
    }

    return {
      verdict: validated.ok ? validated.verdict : undefined,
      usage: snapshotUsage(),
      providerRunId: sessionId,
      ...(actualModel ? { actualModel } : {}),
      billing: resolvedBilling(),
    };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new ProviderTelemetryError("Gemini headless repository review aborted", currentTelemetry());
    }
    throw error;
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    launch.signal.removeEventListener("abort", onAbort);
    controller.signal.removeEventListener("abort", onSessionAbort);

    // Graceful teardown: close ACP session, close stdin EOF, and wait for `agy` (and its stdio
    // `repository-mcp` child) to exit so `audit.jsonl.seal` is published before returning.
    if (child && client) {
      const alive = child.exitCode === null && child.signalCode === null;
      if (alive && sessionId) {
        const closeWait = controller.signal.aborted
          ? Math.min(sessionCloseWaitMs, ABORT_SESSION_CLOSE_WAIT_MS)
          : sessionCloseWaitMs;
        await boundedWait(
          client.request("session/close", { sessionId }).catch(() => {}),
          closeWait,
        );
      }
      await client.close().catch(() => {});
      const exitWait = controller.signal.aborted
        ? Math.min(closeGraceMs, ABORT_CLOSE_GRACE_MS)
        : closeGraceMs;
      if (!(await exitedWithin(child, exitWait))) {
        killedByUs = true;
        killAgyTree(child);
        await exitedWithin(child, Math.min(closeGraceMs, 1_500));
      } else if (GROUPS && child.pid && child.pid > 1) {
        // Even if `agy` itself exited on stdin EOF, sweep its process group so no lingering
        // descendant (e.g. a subprocess spawned during an aborted turn) can outlive the workload.
        try {
          processLifetime.signalTree(child.pid, controller.signal.aborted ? "SIGKILL" : "SIGTERM");
        } catch {
          // Process group already empty.
        }
      }
    }
    if (ownsGeminiDir && geminiDir) {
      rmSync(geminiDir, { recursive: true, force: true });
    }
  }
}
