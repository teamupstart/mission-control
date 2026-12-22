import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { withAgentTraceContext } from "./agent-trace-context.ts";
import { withWorkUnit } from "./agent-work-unit.ts";
import { FactoryDiagnostic, factoryResponseDiagnostic, factoryTurnFailure } from "./factory-droid/diagnostics.ts";
import type { FactoryInbox } from "./factory-droid/inbox.ts";
import { compactionStallMs, type CompactionResult } from "./harness/compaction.ts";
import type { SdkLaunchOptions } from "./harness/types.ts";
import { processLifetime } from "./platform/process-lifetime.ts";
import { spawnSdkChild } from "./sdk/spawn-child.ts";
import { resolveBinPath } from "./util/exec.ts";

interface FactoryConnectionOptions extends Pick<SdkLaunchOptions, "childOwner" | "traceContext" | "workUnitId"> {
  executable?: string;
  apiKey: string | undefined;
  /** Private Droid home. Reuse it when resuming a session. */
  home: string;
  cwd: string;
  signal?: AbortSignal;
}

type Request = (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

interface FactorySessionOptions extends FactoryConnectionOptions {
  /** Private home and transcript belong to this exact native session. */
  managedId?: string;
  /** Only the managed driver wires a fresh operator inbox to every turn. */
  operatorRequests?: true;
  resumeId?: string;
  /** Exact ID from the local Droid catalog. On resume this is an assertion. */
  model?: string;
  /** A level supported by the selected model. On resume this is an assertion. */
  reasoningEffort?: string;
  /** Registered for this session only. The first operation waits until Droid lists exactly these tools. */
  missionMcp?: FactoryMissionMcp;
}

export interface FactoryMissionMcp {
  server: { name: string; command: string; args: string[]; env: Record<string, string> };
  /** The exact tool names the launch approved, which the verified bundle publishes. */
  tools: readonly string[];
  readyTimeoutMs?: number;
}

export interface FactorySession {
  pid: number | null;
  signal: AbortSignal;
  modelId: string | null;
  interrupt(): Promise<void>;
  id: string;
  cwd: string;
  sendText(text: string, options?: FactoryTextTurnOptions): Promise<FactoryTurnOutcome>;
  /** Compact the idle conversation in place, proving the native ID and measured context. */
  compact(customInstructions?: string): Promise<FactoryCompaction>;
}

/** Measured by `droid.get_context_stats` before and after `droid.compact_session`, never inferred. */
export interface FactoryCompaction extends CompactionResult {
  contextWindow: number;
  before: number;
  removedCount: number;
}

export class FactoryCompactionError extends Error {}

interface FactoryTextTurnOptions {
  inbox?: FactoryInbox;
  onAccepted?: () => void;
  onFailure?: (diagnosis: string) => void;
  onUsage?: (usage: z.infer<typeof tokenUsageSchema>) => void;
  onEvidence?: (notification: Record<string, unknown>) => void;
  onText?: (delta: { messageId: string; blockIndex: number; text: string }) => void;
  signal?: AbortSignal;
}

type FactoryTurnOutcome = "completed" | "interrupted" | "failed";

interface FactoryTransport {
  pid: number | null;
  request: Request;
  signal: AbortSignal;
  invalidate(cause?: unknown): void;
  subscribe(listener: (params: unknown) => void, inbox?: FactoryInbox): () => void;
}

const tokenUsageSchema = z.object({
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  cacheReadTokens: z.int().nonnegative(),
  cacheCreationTokens: z.int().nonnegative(),
  thinkingTokens: z.int().nonnegative().optional(),
});

const managedBinding = z.object({
  // load_session normally identifies the session only by the requested id.
  sessionId: z.string().optional(),
  settings: z.object({ autonomyLevel: z.literal("off"), modelId: z.string().min(1) }),
  isAgentLoopInProgress: z.literal(false).optional(),
  workingState: z.literal("idle").optional(),
  queuedMessages: z.array(z.unknown()).max(0).optional(),
});

// The documented client dialect, not a claim about the CLI's advertised version.
const WIRE = { jsonrpc: "2.0", factoryApiVersion: "1.0.0", factoryProtocolVersion: "1.406.0" } as const;
const MAX_FRAME_BYTES = 1024 * 1024;
// We need binding metadata, not native history. Leave headroom for that metadata
// and reject the whole response if an older CLI ignores the history budget.
const BINDING_HISTORY = { loadAllMessages: false, messageLimit: 1, maxBytes: MAX_FRAME_BYTES / 2 };
const REQUEST_TIMEOUT_MS = 10_000;
const TURN_TIMEOUT_MS = 5 * 60_000;
const CLOSE_GRACE_MS = 1_000;
const UNCONFIRMED_TURN = "The Factory turn ended without a confirmed result.";

const frameSchema = z.object({
  jsonrpc: z.literal("2.0"),
  type: z.string().optional(),
  id: z.unknown().optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const catalogEffortsSchema = z.array(z.string()).max(64).optional();
const modelSchema = z.object({
  id: z.string().min(1),
  displayName: z.string(),
  disabled: z.boolean().optional(),
  supportedReasoningEfforts: catalogEffortsSchema,
  disabledReasoningEfforts: catalogEffortsSchema,
});
const modelsSchema = z.object({ models: z.array(modelSchema).max(1000) });
type FactoryModel = z.infer<typeof modelSchema>;

const selectionSchema = z.object({
  modelId: z.string().min(1),
  reasoningEffort: z.string().optional(),
});
const initializedSchema = z.object({
  sessionId: z.string().min(1),
  worktree: z.object({ path: z.string().min(1) }).optional(),
  settings: z.unknown().optional(),
});
const resumedSchema = z.object({ cwd: z.string().min(1), settings: z.unknown().optional() });
const notificationSchema = z.object({
  sessionId: z.string().optional(),
  notification: z.object({ type: z.string() }).loose(),
});
const textDeltaSchema = z.object({
  messageId: z.string(),
  blockIndex: z.int().nonnegative(),
  textDelta: z.string(),
});
const turnAcknowledgmentSchema = z.object({});
const mcpServersSchema = z.object({
  servers: z.array(z.object({
    name: z.string(),
    status: z.string(),
    source: z.string(),
    serverType: z.string(),
    blockedByPolicy: z.boolean().optional(),
  }).loose()).max(256),
}).loose();
const mcpToolsSchema = z.object({
  tools: z.array(z.object({ serverName: z.string(), name: z.string(), isEnabled: z.boolean() }).loose()).max(4096),
}).loose();
const MISSION_READY_TIMEOUT_MS = 20_000;
const MISSION_READY_POLL_MS = 100;
// Factory connects servers passed at session setup asynchronously, so the setup reply proves nothing.
const MISSION_SERVER_SOURCES = new Set(["runtime", "dynamic"]);
const compactionSchema = z.object({ newSessionId: z.string().min(1), removedCount: z.int().nonnegative() });
const contextStatsSchema = z.object({
  used: z.int().nonnegative(),
  remaining: z.int().nonnegative(),
  limit: z.int().positive(),
  accuracy: z.string().optional(),
});

export class FactorySelectionError extends Error {}

/** One Droid process, with serial JSON-RPC calls and an optional session observer. */
async function withFactoryTransport<T>(
  options: FactoryConnectionOptions,
  failure: string,
  operation: (transport: FactoryTransport) => Promise<T>,
): Promise<T> {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) throw new Error("Set FACTORY_API_KEY before running the Factory SDK probe.");
  const execPath = await resolveBinPath(options.executable ?? "droid");
  if (!execPath) throw new Error("Droid CLI is unavailable. Install droid or supply its executable path.");

  options.signal?.throwIfAborted();
  const child = spawnSdkChild(execPath, ["exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc"], {
    ...processLifetime.treeRootOptions,
    cwd: options.cwd,
    env: withWorkUnit(withAgentTraceContext({
      HOME: options.home,
      TMPDIR: options.home,
      PATH: process.env.PATH,
      LANG: process.env.LANG,
      FACTORY_DROID_AUTO_UPDATE_ENABLED: "false",
      FACTORY_REQUIRE_FOLDER_TRUST: "1",
      FACTORY_API_KEY: apiKey,
    }, options.traceContext), options.workUnitId),
  }, options.childOwner);
  const lifetime = new AbortController();
  let listener: ((params: unknown) => void) | undefined;
  let inbox: FactoryInbox | undefined;
  let pending: { id: string; resolve(result: unknown): void; reject(reason: Error): void } | undefined;
  let closing = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (closing) return;
    closing = true;
    killTimer = setTimeout(() => {
      processLifetime.killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
    }, CLOSE_GRACE_MS);
    child.stdin.end();
  };
  const fail = (cause?: unknown) => {
    const diagnostic = cause instanceof FactoryDiagnostic ? cause : undefined;
    lifetime.abort(diagnostic);
    pending?.reject(diagnostic ?? new Error(failure));
    stop();
  };
  options.signal?.addEventListener("abort", fail, { once: true });
  const closed = new Promise<void>((resolve) => child.once("close", () => {
    closing = true;
    clearTimeout(killTimer);
    // A descendant can outlive a clean Droid exit with its stdio redirected.
    if (child.pid) processLifetime.killTree(child);
    fail();
    resolve();
  }));
  // A descendant can keep stdout open after Droid dies. Bound the drain
  // while still letting buffered terminal notifications arrive before close.
  child.once("exit", stop);
  child.once("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stdout.once("end", fail);
  child.stderr.on("error", fail);
  child.stderr.resume();

  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (lifetime.signal.aborted) return;
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const rawLine = buffer.slice(0, newline);
      if (Buffer.byteLength(rawLine) > MAX_FRAME_BYTES) return fail(new FactoryDiagnostic("frame-limit"));
      const line = rawLine.trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try {
        const frame = frameSchema.parse(JSON.parse(line));
        // Reverse requests have their own id space and can arrive in the same
        // read as our send acknowledgement. They never consume the pending call.
        if (frame.method !== undefined && frame.id != null) {
          const { id, method, params } = frame;
          const active = inbox;
          if (!active || closing || frame.type !== "request" || typeof id !== "string" || !id || id.length > 500 ||
            frame.result !== undefined || frame.error !== undefined || JSON.stringify(frame).includes(apiKey)) return fail();
          active.receive(id, method, params, (result) => {
            if (closing || lifetime.signal.aborted || inbox !== active) throw new Error(failure);
            child.stdin.write(JSON.stringify({ ...WIRE, type: "response", id, result }) + "\n");
          });
          continue;
        }
        if (frame.method === "droid.disconnect") return fail();
        if (frame.method === "droid.session_notification") {
          if (JSON.stringify(frame.params ?? null).includes(apiKey)) return fail();
          listener?.(frame.params);
          if (lifetime.signal.aborted) return;
          continue;
        }
        const request = pending;
        if (!request || frame.id !== request.id) continue;
        if (frame.error !== undefined) {
          const error = z.object({ code: z.unknown() }).safeParse(frame.error);
          return fail(error.success ? factoryResponseDiagnostic(error.data.code) : undefined);
        }
        if (frame.result === undefined || JSON.stringify(frame.result).includes(apiKey)) return fail();
        pending = undefined;
        request.resolve(frame.result);
      } catch {
        return fail();
      }
    }
    if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) fail(new FactoryDiagnostic("frame-limit"));
  });

  const request: Request = async (method, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) => {
    if (lifetime.signal.reason instanceof FactoryDiagnostic) throw lifetime.signal.reason;
    if (lifetime.signal.aborted || pending) throw new Error(failure);
    const id = randomUUID();
    const timer = setTimeout(fail, timeoutMs);
    try {
      return await new Promise<unknown>((resolve, reject) => {
        pending = { id, resolve, reject };
        child.stdin.write(JSON.stringify({ ...WIRE, type: "request", id, method, params }) + "\n");
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  };

  try {
    return await operation({
      pid: child.pid ?? null,
      request,
      signal: lifetime.signal,
      invalidate: fail,
      subscribe(next, requests) {
        listener = next;
        inbox = requests;
        return () => { listener = undefined; inbox = undefined; };
      },
    });
  } catch (error) {
    // Protocol frames, launch failures and stderr can carry vendor or credential data.
    if (error instanceof FactorySelectionError || error instanceof FactoryDiagnostic) throw error;
    throw new Error(failure);
  } finally {
    options.signal?.removeEventListener("abort", fail);
    stop();
    await closed;
  }
}

async function readFactoryModels(request: Request): Promise<FactoryModel[]> {
  return modelsSchema.parse(await request("droid.list_models")).models;
}

export async function listFactoryModels(options: FactoryConnectionOptions) {
  return withFactoryTransport(
    options,
    "Factory model discovery failed. Check the Droid CLI version, API key, and network.",
    ({ request }) => readFactoryModels(request),
  );
}

function validateFactoryModel(models: FactoryModel[], id: string, effort: string | undefined): void {
  const model = models.find((entry) => entry.id === id);
  if (!model || model.disabled) {
    throw new FactorySelectionError("The selected Factory model is unavailable in Droid's catalog.");
  }
  if (effort !== undefined && (!model.supportedReasoningEfforts?.includes(effort) || model.disabledReasoningEfforts?.includes(effort))) {
    throw new FactorySelectionError("The selected reasoning effort is unavailable for the Factory model.");
  }
}

type MissionState = "ready" | "pending" | "refused" | "stale";

async function missionToolState(request: Request, mission: FactoryMissionMcp): Promise<MissionState> {
  const { name } = mission.server;
  const listed = mcpServersSchema.parse(await request("droid.list_mcp_servers"));
  const server = listed.servers.find((entry) => entry.name === name);
  if (!server) return "pending";
  if (server.status === "connecting") return "pending";
  // A user, project or organization server of the same name is not the launch's registration.
  if (server.status !== "connected" || server.serverType !== "stdio" || server.blockedByPolicy
    || !MISSION_SERVER_SOURCES.has(server.source)) return "refused";
  const published = mcpToolsSchema.parse(await request("droid.list_mcp_tools")).tools.filter((tool) => tool.serverName === name);
  const expected = new Set(mission.tools);
  if (published.some((tool) => !expected.has(tool.name))) return "stale";
  const enabled = new Set(published.filter((tool) => tool.isEnabled).map((tool) => tool.name));
  if (published.some((tool) => expected.has(tool.name) && !tool.isEnabled)) return "refused";
  return mission.tools.every((tool) => enabled.has(tool)) ? "ready" : "pending";
}

/** Never imply launch success: a missing, refused, delayed or stale tool set stops the session before any turn. */
async function awaitMissionTools(request: Request, mission: FactoryMissionMcp): Promise<void> {
  const deadline = Date.now() + (mission.readyTimeoutMs ?? MISSION_READY_TIMEOUT_MS);
  for (;;) {
    const state = await missionToolState(request, mission);
    if (state === "ready") return;
    if (state === "refused") throw new FactoryDiagnostic("mission-tools-refused");
    if (state === "stale") throw new FactoryDiagnostic("mission-tools-stale");
    if (Date.now() >= deadline) throw new FactoryDiagnostic("mission-tools-delayed");
    await new Promise((resolve) => setTimeout(resolve, MISSION_READY_POLL_MS));
  }
}

/** Bind one local Droid process to a verified checkout for the lifetime of the callback. */
export async function withFactorySession<T>(
  options: FactorySessionOptions,
  operation: (session: FactorySession) => Promise<T>,
): Promise<T> {
  const cwd = await realpath(options.cwd);
  const { resumeId, model: modelId, reasoningEffort } = options;
  const failure = resumeId
    ? "Factory session resume failed or restored a different directory."
    : "Factory session creation or operation failed.";
  return withFactoryTransport({ ...options, cwd }, failure, async (transport) => {
    const { request } = transport;
    const models = modelId !== undefined || reasoningEffort !== undefined ? await readFactoryModels(request) : undefined;
    if (models && modelId !== undefined) validateFactoryModel(models, modelId, reasoningEffort);
    const managedId = options.managedId;
    const interactive = Boolean(managedId && options.operatorRequests);
    const mission = options.missionMcp;
    const sessionOptions = {
      autoRejectPermissionRequests: !interactive, disableBuiltinSkills: true,
      ...(mission ? { mcpServers: [mission.server] } : {}),
    };
    const load = (sessionId: string) => request("droid.load_session", { sessionId, ...sessionOptions, ...BINDING_HISTORY });
    let boundModelId: string | null = null;
    const verifyBinding = (result: unknown) => {
      if (!managedId) return;
      const binding = managedBinding.parse(result);
      if (binding.sessionId !== undefined && binding.sessionId !== managedId) throw new Error(failure);
      boundModelId = binding.settings.modelId;
    };
    let id: string;
    let reportedCwd: string | undefined;
    let settings: unknown;
    if (resumeId) {
      const result = await load(resumeId);
      if (managedId && resumeId !== managedId) throw new Error(failure);
      verifyBinding(result);
      id = resumeId;
      ({ cwd: reportedCwd, settings } = resumedSchema.parse(result));
    } else {
      const result = await request("droid.initialize_session", {
        machineId: "default", cwd, ...sessionOptions, modelId, reasoningEffort,
        ...(managedId ? { sessionId: managedId, autonomyLevel: "off" } : {}),
      });
      verifyBinding(result);
      const session = initializedSchema.parse(result);
      id = session.sessionId;
      reportedCwd = session.worktree?.path;
      settings = session.settings;
    }
    const useSession = async () => {
      if (reportedCwd === undefined) {
        // Initialization can omit the directory. Reload the fresh session in
        // the same child to read its cwd without changing checkout trust.
        const result = await load(id);
        verifyBinding(result);
        ({ cwd: reportedCwd, settings } = resumedSchema.parse(result));
      }
      if (!isAbsolute(reportedCwd) || await realpath(reportedCwd) !== cwd) {
        throw new Error("Factory session opened in an unexpected directory.");
      }
      if (models) {
        const reported = selectionSchema.safeParse(settings);
        if (!reported.success || (modelId !== undefined && reported.data.modelId !== modelId)
          || (reasoningEffort !== undefined && reported.data.reasoningEffort !== reasoningEffort)) {
          throw new FactorySelectionError("Droid did not confirm the requested Factory model settings.");
        }
        // For an effort-only selection, the active model is known once Droid opens the session.
        if (modelId === undefined) validateFactoryModel(models, reported.data.modelId, reasoningEffort);
      }
      if (transport.signal.aborted) throw new Error(failure);
      if (mission) await awaitMissionTools(request, mission);
      const gate = { busy: false };
      return await operation({
        id, cwd, modelId: boundModelId, pid: transport.pid, signal: transport.signal,
        sendText: factoryTextSender(transport, id, interactive, gate),
        compact: (instructions) => compactSession(transport, id, gate, instructions),
        async interrupt() {
          const ack = await request("droid.interrupt_session");
          if (!turnAcknowledgmentSchema.safeParse(ack).success) {
            transport.invalidate();
            throw new Error("Factory did not confirm the interrupt.");
          }
        },
      });
    };
    const result = await useSession().catch(async (error: unknown) => {
      // A failed close must not hide why the session was refused.
      if (!transport.signal.aborted) await request("droid.close_session").catch(() => {});
      throw error;
    });
    await request("droid.close_session");
    return result;
  });
}

async function contextStats(request: Request) {
  const stats = contextStatsSchema.parse(await request("droid.get_context_stats"));
  // An estimate is not a measurement, and a window the native counts cannot fit in is not a window.
  if (stats.accuracy !== "exact" || stats.used > stats.limit) throw new Error("Factory context stats are not an exact measurement.");
  return stats;
}

/**
 * One in-place native compaction. Success needs the same native ID back and an exact,
 * strictly lower measured context. Any timeout or lost connection closes the transport,
 * so no receipt can follow an outcome that was not confirmed.
 */
async function compactSession(
  transport: FactoryTransport,
  sessionId: string,
  gate: { busy: boolean },
  customInstructions: string | undefined,
): Promise<FactoryCompaction> {
  if (gate.busy) throw new FactoryCompactionError("A Factory turn or compaction is already running.");
  if (transport.signal.aborted) throw new FactoryCompactionError("Factory Droid is closed.");
  gate.busy = true;
  try {
    const before = await contextStats(transport.request);
    const reply = compactionSchema.parse(await transport.request(
      "droid.compact_session", customInstructions ? { customInstructions } : {}, compactionStallMs(),
    ));
    if (reply.newSessionId !== sessionId) {
      // The child may now be bound to another conversation. Nothing may write through it.
      transport.invalidate();
      throw new FactoryCompactionError("Factory compaction changed the native session ID.");
    }
    const after = await contextStats(transport.request);
    if (after.limit !== before.limit || after.used >= before.used) {
      throw new FactoryCompactionError("Factory compaction did not lower the measured context.");
    }
    // A disconnect can arrive in the same read as the final stats.
    if (transport.signal.aborted) throw new Error("closed");
    return { before: before.used, contextTokens: after.used, contextWindow: after.limit, removedCount: reply.removedCount };
  } catch (error) {
    if (error instanceof FactoryCompactionError) throw error;
    transport.invalidate();
    throw new FactoryCompactionError("Factory compaction was not confirmed.");
  } finally {
    gate.busy = false;
  }
}

function factoryTextSender(
  transport: FactoryTransport, sessionId: string, interactive: boolean, gate: { busy: boolean },
): FactorySession["sendText"] {
  return async (text, options = {}) => {
    if (gate.busy) throw new Error("A Factory turn is already running.");
    if (transport.signal.aborted || options.signal?.aborted) throw new Error("The Factory turn cannot start.");

    if (Boolean(options.inbox) !== interactive) throw new Error("Factory turn has no matching permission policy.");
    const { inbox } = options;
    gate.busy = true;
    const turnId = randomUUID();
    let resolveOutcome!: (result: FactoryTurnOutcome) => void;
    let rejectOutcome!: (error: Error) => void;
    const outcome = new Promise<FactoryTurnOutcome>((resolve, reject) => {
      resolveOutcome = resolve;
      rejectOutcome = reject;
    });
    let completed = false;
    const abort = () => {
      inbox?.close();
      const reason = transport.signal.reason;
      rejectOutcome(reason instanceof FactoryDiagnostic ? reason : new Error(UNCONFIRMED_TURN));
    };
    transport.signal.addEventListener("abort", abort, { once: true });
    options.signal?.addEventListener("abort", transport.invalidate, { once: true });
    const timer = setTimeout(() => transport.invalidate(new FactoryDiagnostic("turn-timeout")), TURN_TIMEOUT_MS);
    const unsubscribe = transport.subscribe((params) => {
      if (completed) return;
      const parsed = notificationSchema.safeParse(params);
      if (!parsed.success || (parsed.data.sessionId !== undefined && parsed.data.sessionId !== sessionId)) return;
      const { notification } = parsed.data;
      if (notification.type === "permission_resolved") {
        inbox?.resolve(z.string().parse(notification.requestId));
      } else if (inbox && notification.type === "ask_user_resolved") {
        for (const id of z.array(z.string()).parse(notification.requestIds)) inbox.resolve(id);
      } else if (notification.type === "agent_turn_completed") {
        if (typeof notification.turnId !== "string") {
          transport.invalidate();
          return;
        }
        if (notification.turnId !== turnId) return;
        completed = true;
        inbox?.close();
        const usage = tokenUsageSchema.safeParse(notification.tokenUsage);
        if (usage.success) options.onUsage?.(usage.data);
        const reason = notification.reason;
        if (reason === "completed") resolveOutcome("completed");
        else if (reason === "cancelled") resolveOutcome("interrupted");
        else {
          options.onFailure?.(factoryTurnFailure(reason));
          resolveOutcome("failed");
        }
      } else {
        // The documented content notifications omit turnId. The bound one-session
        // child and exclusive outstanding send scope those to this turn. Never use a
        // mismatched ID when a newer peer supplies one.
        if (notification.turnId !== undefined && notification.turnId !== turnId) return;
        options.onEvidence?.(notification);
        if (options.onText && notification.type === "assistant_text_delta") {
          const delta = textDeltaSchema.parse(notification);
          options.onText({ messageId: delta.messageId, blockIndex: delta.blockIndex, text: delta.textDelta });
        }
      }
    }, inbox);
    try {
      // A response can arrive after the completion notification on a fast turn.
      const [, result] = await Promise.all([
        transport.request("droid.add_user_message", {
          messageId: turnId, text, queuePlacement: "end_of_turn",
        }).then((ack) => {
          turnAcknowledgmentSchema.parse(ack);
          options.onAccepted?.();
        }),
        outcome,
      ]);
      return result;
    } catch (error) {
      transport.invalidate();
      if (error instanceof FactoryDiagnostic) throw error;
      throw new Error(UNCONFIRMED_TURN);
    } finally {
      clearTimeout(timer);
      unsubscribe();
      transport.signal.removeEventListener("abort", abort);
      options.signal?.removeEventListener("abort", transport.invalidate);
      gate.busy = false;
    }
  };
}

export async function probeFactorySession(options: FactoryConnectionOptions): Promise<void> {
  const managedId = randomUUID();
  await withFactorySession({ ...options, managedId }, async () => {});
  await withFactorySession({ ...options, managedId, resumeId: managedId }, async () => {});
}
