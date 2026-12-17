import { liveRun } from "../live-run.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launchEffortLevels, normalizeHarnessModelSelection } from "@shared/harness-capabilities.ts";
import { splitAgyModelId } from "@shared/model.ts";
import type { LlmRunOptions } from "@shared/llm.ts";
import type { LlmSpendModelUsage } from "@shared/llm-spend.ts";
import { locateExecutable } from "../executables/locator.ts";
import { requireAgyVersion } from "../agy/version.ts";
import { AppServerClient, AppServerError, type AppServerTransport } from "../harness/codex/app-server/client.ts";
import { readFrames } from "../harness/codex/sdk-deps.ts";
import type { RequestId } from "../harness/codex/app-server/protocol.ts";
import { isGeminiUnsupportedAccountText } from "../harness/gemini/auth-diagnosis.ts";
import { setAwakeTimeout } from "../host-suspend.ts";
import {
  agentSubprocessEnv,
  cleanupAgentSubprocessEnv,
  dropPaneIdentityEnv,
} from "../agent-subprocess-env.ts";
import { isProviderCapacityMessage, ProviderFailure } from "./provider-failure.ts";
import { processLifetime } from "../platform/process-lifetime.ts";

// Gemini's `headless` offline transport: ONE prompt through a one-shot `agy acp` session on the
// operator's Antigravity login.
//
// ## Why ACP and not `agy -p`
//
// Decision D8 is "always launch agy with `--disable-telemetry`", and agy 1.5.28 rejects that flag
// in print mode: `agy -p ... --disable-telemetry` exits 2, "flags provided but not defined"
// (`spike-findings.md` answer 24). Only `agy acp` defines it. So a run here is the smallest ACP
// conversation there is - `initialize`, `session/new`, one `session/prompt`, `session/close` -
// and the process ends. It costs one process per call, the same as `-p` did, and it buys more
// than the flag:
//
//  - every tool the agent wants to run that agy would ask about arrives as
//    `session/request_permission`, and this runner answers each one `reject_once`, so the
//    lockdown is enforced on our side of the protocol, not left to a print-mode policy;
//  - the client advertises no file system and no terminal, and passes no MCP server;
//  - a caller's system prompt reaches agy's own slot (`_meta.antigravity.systemPrompt.append`,
//    measured to take effect) instead of being pasted ahead of the prompt. agy offers no way to
//    replace its default instructions, so here `LlmRunOptions.systemPrompt` is APPENDED to them,
//    the one deviation from that option's contract (stated there too).
//
// The refusal reaches only the calls agy asks about. agy's `default` mode grants reads inside
// the workspace without asking ("workspace-scoped read access under the default review mode ...
// while strictly maintaining confirmation prompts for file modifications and external access",
// agy's changelog), so the workspace is an empty directory made for the run. A read or listing
// outside it is one agy asks about: measured live on 1.5.29, a `read_file` of a file outside the
// workspace and a `run_command` listing of its directory each arrived as `request_permission`
// (options `allow_once` / `reject_once`), were refused, and neither the file's text nor its name
// reached any frame. The scripted-agy test in `gemini-llm-runner.test.ts` replays those two
// calls. The run stays in `default` because `auto` reads outside the workspace without asking.
//
// ## The private `--gemini-dir`
//
// Every run gets its own `--gemini-dir`, inside the disposable state home `agentSubprocessEnv`
// mints and `cleanupAgentSubprocessEnv` removes. agy still signs in there (the login is in the
// keychain; measured on 1.5.28 and 1.5.29), but nothing of the operator's agy configuration is
// read: not their `mcp_config.json` servers (which otherwise load into EVERY ACP session, answer
// 18), not their skills, hooks or saved permission grants, and not their settings. And nothing
// is written into it: the conversation, transcript and logs agy keeps for each session land in
// the private directory and are deleted with it, so background jobs never fill the operator's
// `agy` conversation list. An install that relies on an API key in agy's own settings therefore
// falls back to the saved Google login here; the `sdk` transport is the API-key route.

const DEFAULT_TIMEOUT_MS = Number(process.env.MISSION_GEMINI_TIMEOUT_MS || 120_000);
const FAILURE_DETAIL_MAX = 300;
/** How long agy has to exit after its input closes, before its process group is killed. */
const CLOSE_GRACE_MS = 2_000;
/** How long the run waits for agy's last frames after it exits on its own. */
const EXIT_DRAIN_MS = 1_000;
/** How long a best-effort `session/close` may wait for agy's acknowledgement before release. */
const SESSION_CLOSE_WAIT_MS = 2_000;

/** The first frame of the quota refusal agy streams as a reply (`spike-findings.md` answer 15). */
const QUOTA_REFUSAL = /\bindividual quota reached\b/i;

/** The ACP launch flags every headless run uses, before its private `--gemini-dir`. */
export const AGY_HEADLESS_ARGS = ["acp", "--disable-telemetry"] as const;

/** The ACP permission mode a headless session runs in: every edit and command asks first. */
export const AGY_HEADLESS_MODE = "default";

/** What the runner tells agy it can do for it: nothing. */
export const AGY_HEADLESS_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
} as const;

const GROUPS = process.platform !== "win32";

const live = new Set<ChildProcess>();
/** Runs this process killed, so their exit reads as ours rather than as agy failing. */
const killedRuns = new WeakSet<ChildProcess>();

function killTree(child: ChildProcess): void {
  killedRuns.add(child);
  if (GROUPS) processLifetime.killTree(child);
  else child.kill("SIGKILL");
}

/** Kill every headless agy run this process started. */
export function killLiveAgyRuns(): void {
  for (const child of live) killTree(child);
  live.clear();
}

let exitHooked = false;
function hookExitOnce(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", killLiveAgyRuns);
}

/** One bounded, single-line diagnostic. Never the reply text, which may repeat the prompt. */
function safeFailureText(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, FAILURE_DETAIL_MAX);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * `PromptResponse.usage` as spend, or null when the turn reported none.
 *
 * agy's counts do not overlap (`totalTokens = inputTokens + cachedReadTokens + cachedWriteTokens
 * + outputTokens` held on every measured turn), unlike Gemini CLI's, whose input included the
 * cached part - so nothing is subtracted here. `thoughtTokens` is outside that sum, so it is part
 * of `outputTokens`, and is recorded as the reasoning share of it.
 */
export function agyPromptUsage(modelId: string, raw: unknown): LlmSpendModelUsage | null {
  const usage = asRecord(raw);
  if (!usage) return null;
  const output = count(usage.outputTokens);
  return {
    modelId,
    input: count(usage.inputTokens),
    output,
    reasoningOutput: Math.min(count(usage.thoughtTokens), output),
    cacheRead: count(usage.cachedReadTokens),
    cacheWrite: count(usage.cachedWriteTokens),
    reportedCostUsd: null,
  };
}

/**
 * A JSON-RPC error from agy, as the failure the offline callers act on.
 *
 * A refused sign-in or account is `authentication` (signing in again, or a different account, is
 * the only fix). A capacity or rate refusal is a retryable provider failure. A malformed request
 * is ours and stays an ordinary error, so it never reads as the provider being down.
 */
export function agyRpcFailure(error: AppServerError, during: string): Error {
  const detail = safeFailureText(error.message);
  if (error.code === -32602 || error.code === -32601 || error.code === -32700) {
    return new Error(`agy refused ${during}: ${detail || `error ${error.code}`}`);
  }
  if (/\bauthentication required\b|\bnot (?:signed|logged) in\b|\bplease (?:sign|log) ?in\b/i.test(error.message)
    || isGeminiUnsupportedAccountText(error.message)) {
    return new ProviderFailure(`agy ${during}: ${detail}`, "unauthenticated", "authentication");
  }
  if (error.code === 429 || /\bresource_exhausted\b/i.test(error.message) || isProviderCapacityMessage(error.message)) {
    return new ProviderFailure(`agy ${during}: ${detail}`, null, "retryable");
  }
  return new ProviderFailure(`agy ${during}: ${detail || `error ${error.code}`}`);
}

/** What the run collected from the session's updates. */
interface TurnText {
  /** Reply text, one entry per agy message (`messageId`), in order. */
  messages: Array<{ id: string | null; text: string }>;
}

function appendChunk(turn: TurnText, update: Record<string, unknown>): void {
  const content = asRecord(update.content);
  if (content?.type !== "text" || typeof content.text !== "string") return;
  const id = typeof update.messageId === "string" ? update.messageId : null;
  const last = turn.messages.at(-1);
  if (last && last.id === id) last.text += content.text;
  else turn.messages.push({ id, text: content.text });
}

/**
 * The reply: agy's LAST message of the turn.
 *
 * A turn in which the agent tried a tool first is several messages (`step-N`), and the earlier
 * ones are its narration around the refused call ("I'll write the file ..."). The last message is
 * the answer, which is also what print mode's `response` held.
 */
function replyText(turn: TurnText): string {
  return turn.messages.at(-1)?.text.trim() ?? "";
}

/** The permission answer that refuses: agy's `reject_once` option, else a cancelled outcome. */
export function refusePermission(params: unknown): { outcome: Record<string, unknown> } {
  const options = Array.isArray(asRecord(params)?.options) ? asRecord(params)!.options as unknown[] : [];
  const reject = options
    .map(asRecord)
    .find((option) => option && typeof option.optionId === "string" && String(option.kind).startsWith("reject"));
  return reject
    ? { outcome: { outcome: "selected", optionId: reject.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

/** The model ids agy offers in this session: effort-suffixed ids and the base ids of the picker. */
function offeredModels(session: Record<string, unknown>): Set<string> {
  const ids = new Set<string>();
  const models = asRecord(session.models);
  for (const model of Array.isArray(models?.availableModels) ? models.availableModels : []) {
    const id = asRecord(model)?.modelId;
    if (typeof id === "string") ids.add(id);
  }
  for (const option of configOptions(session)) {
    if (option.id !== "model") continue;
    for (const value of optionValues(option)) ids.add(value);
  }
  return ids;
}

function configOptions(session: Record<string, unknown> | null | undefined): Record<string, unknown>[] {
  return (Array.isArray(session?.configOptions) ? session.configOptions : [])
    .map(asRecord)
    .filter((option): option is Record<string, unknown> => option !== null);
}

function optionValues(option: Record<string, unknown>): string[] {
  return (Array.isArray(option.options) ? option.options : [])
    .map((entry) => asRecord(entry)?.value)
    .filter((value): value is string => typeof value === "string");
}

function configCurrentValue(options: Record<string, unknown>[], id: string): string | null {
  const value = options.find((entry) => entry.id === id)?.currentValue;
  return typeof value === "string" && value ? value : null;
}

/** The thinking level to ask for, when the caller named one and the active model offers it. */
function thoughtLevel(
  options: Record<string, unknown>[],
  modelId: string,
  switchedModel: boolean,
  opts: LlmRunOptions,
): string | null {
  const wanted = opts.effort ?? (opts.thinking === "off" ? "low" : null);
  if (!wanted) return null;
  const optionModel = configCurrentValue(options, "model");
  const optionsMatchModel = !switchedModel ||
    (optionModel !== null && splitAgyModelId(optionModel).baseId === splitAgyModelId(modelId).baseId);
  if (optionsMatchModel) {
    const option = options.find((entry) => entry.id === "thought_level");
    return option && optionValues(option).includes(wanted) ? wanted : null;
  }
  // When `session/set_model` succeeded before a `config_option_update` frame updated the active
  // model's options, validate against the destination model's known effort levels rather than
  // the opening model's stale list.
  return (launchEffortLevels("gemini", modelId) as readonly string[]).includes(wanted) ? wanted : null;
}

/** A transport over one spawned `agy acp`, framed the way every ACP peer here is. */
function childTransport(child: ChildProcess): AppServerTransport {
  const failure: { error: Error | null } = { error: null };
  const fail = (error: Error): void => {
    failure.error ??= error;
    child.stdout?.destroy(failure.error);
  };
  child.on("error", fail);
  child.stdin?.on("error", () => {});
  return {
    pid: child.pid ?? null,
    send(frame) {
      if (!child.stdin || child.stdin.destroyed) throw new Error("agy has closed its input");
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    },
    frames: readFrames(child, failure, undefined, (mib) => `agy sent one message longer than ${mib} MiB`),
    async close() {
      child.stdin?.end();
    },
  };
}

/** Wait for `work`, but for no longer than `ms`. */
function boundedWait(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([work.then(() => {}), expiry]).finally(() => clearTimeout(timer));
}

function exitedWithin(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export interface AgyOneShotResult {
  text: string;
  /** agy's session id, the run id spend is reported under. */
  sessionId: string;
  models: LlmSpendModelUsage[];
}

/**
 * Run one prompt through a fresh `agy acp` session and return its reply.
 *
 * `report` receives the turn's usage the moment the prompt answers, before any check that might
 * refuse the reply: a turn that answered nothing still spent.
 */
export async function runAgyOneShot(
  prompt: string,
  opts: LlmRunOptions,
  report: (runId: string, models: LlmSpendModelUsage[]) => void,
): Promise<string> {
  // Images go only through the SDK transport: this runner grants agy no file access, so it has no
  // way to attach one, and dropping the list silently would be worse than refusing.
  if (opts.images && opts.images.length > 0) {
    throw new Error("The Gemini headless transport (Antigravity CLI) cannot attach images. Switch the Gemini transport to sdk in Settings > Models to send image evidence.");
  }
  // `timeoutMs` bounds the whole call, so the clock starts before the locator and the version
  // probe, and the run itself gets only what they left.
  const budgetMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = performance.now();
  const preflightDeadline = AbortSignal.timeout(budgetMs);
  const preflight = opts.signal ? AbortSignal.any([opts.signal, preflightDeadline]) : preflightDeadline;
  const preflightTimedOut = (): boolean => preflightDeadline.aborted && !opts.signal?.aborted;
  let executable: Awaited<ReturnType<typeof locateExecutable>>;
  try {
    executable = await locateExecutable("agy", preflight);
    preflight.throwIfAborted();
    if (!executable) throw new Error('agent binary "agy" not found in the executable environment. Install the Antigravity CLI and sign in with `agy acp --login`.');
    liveRun.assertCanStart();
    await requireAgyVersion(executable.path, preflight);
    preflight.throwIfAborted();
  } catch (error) {
    if (preflightTimedOut()) throw new Error("gemini headless run timed out");
    throw error;
  }
  const remainingMs = Math.max(0, budgetMs - (performance.now() - startedAt));
  if (remainingMs === 0) throw new Error("gemini headless run timed out");

  const env: Record<string, string> = agentSubprocessEnv(process.env);
  let child: ChildProcess;
  let cwd: string;
  try {
    env.MISSION_HEADLESS = "1";
    dropPaneIdentityEnv(env);
    const stateHome = env.MISSION_HOME!;
    const geminiDir = join(stateHome, "agy");
    cwd = join(stateHome, "workspace");
    mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    liveRun.assertCanStart();
    child = spawn(executable.path, [...AGY_HEADLESS_ARGS, "--gemini-dir", geminiDir], {
      ...(GROUPS ? processLifetime.treeRootOptions : {}),
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    cleanupAgentSubprocessEnv(env);
    throw error instanceof Error ? error : new Error(String(error));
  }
  hookExitOnce();
  live.add(child);
  // Read and discard: agy logs to stderr, and a pipe nobody drains blocks the writer. Its text can
  // carry account details, so none of it reaches a failure message.
  child.stderr?.resume();

  const turn: TurnText = { messages: [] };
  let sessionId = "";
  let latestConfigOptions: Record<string, unknown>[] = [];
  const client = new AppServerClient(childTransport(child), {
    request(method: string, id: RequestId, params: unknown) {
      if (method === "session/request_permission") {
        client.respond(id, refusePermission(params));
        return;
      }
      // No file system, no terminal: anything else agy asks the client to do is refused.
      client.respondError(id, -32601, "Mission Control's offline runs grant agy no client capabilities");
    },
    notification(method: string, params: unknown) {
      if (method !== "session/update") return;
      const body = asRecord(params);
      if (sessionId && body?.sessionId !== sessionId) return;
      const update = asRecord(body?.update);
      if (update?.sessionUpdate === "agent_message_chunk") appendChunk(turn, update);
      if (update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
        latestConfigOptions = configOptions(update);
      }
    },
  }, "agy");

  const exitDescription = (): string => {
    if (killedRuns.has(child)) return "on shutdown";
    return String(child.signalCode ?? child.exitCode ?? "unexpectedly");
  };

  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    // Set once `session/prompt` has answered: from then on the reply is in hand, and agy exiting
    // during the best-effort close is the end of the session, not a failure of the run.
    let answered = false;
    /**
     * End the run: stop agy (gracefully, or at once with `kill`), wait for it to exit, delete
     * its state home, and only then settle. A caller never gets an answer while the process or
     * its private agy directory is still there.
     */
    const settle = (outcome: () => void, kill = false): void => {
      if (settled) return;
      settled = true;
      timer.clear();
      opts.signal?.removeEventListener("abort", onAbort);
      if (kill) killTree(child);
      void release().then(outcome);
    };
    const release = async (): Promise<void> => {
      if (!killedRuns.has(child) && child.exitCode === null && child.signalCode === null) {
        // Closing stdin ends the ACP connection, agy's own graceful stop.
        await client.close().catch(() => {});
        if (!(await exitedWithin(child, CLOSE_GRACE_MS))) killTree(child);
      }
      // A killed group exits at once; the bound only covers a process that ignores SIGKILL's
      // delivery for a moment. Its whole process group, with whatever it started, goes with it.
      await exitedWithin(child, CLOSE_GRACE_MS);
      live.delete(child);
      cleanupAgentSubprocessEnv(env);
    };
    // Awake time, not wall time (see `host-suspend.ts`).
    const timer = setAwakeTimeout(
      () => settle(() => reject(new Error("gemini headless run timed out")), true),
      remainingMs,
    );
    const onAbort = (): void => settle(() => reject(new Error("gemini headless run aborted")), true);
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    // A run this process killed settles on `exit`, not when stdout closes: a grandchild outside
    // the group could hold the pipe open forever. One that exits on its own gets a moment to
    // deliver its last frames (an error answer) before it is reported as an exit.
    child.on("exit", () => {
      if (settled || answered) return;
      if (killedRuns.has(child)) {
        settle(() => reject(new Error(`agy exited ${exitDescription()}`)));
        return;
      }
      setTimeout(() => settle(() => reject(new Error(`agy exited ${exitDescription()} before it answered`))), EXIT_DRAIN_MS).unref();
    });

    void client.pump().catch(() => {});

    const step = async <R>(method: string, params: unknown, during: string): Promise<R> => {
      try {
        return await client.request<R>(method, params);
      } catch (error) {
        if (error instanceof AppServerError) throw agyRpcFailure(error, during);
        if (client.ended) {
          // agy's output can close a moment before its exit status is known: wait for it, so the
          // failure names how agy ended rather than "unexpectedly".
          await exitedWithin(child, EXIT_DRAIN_MS);
          throw new Error(`agy exited ${exitDescription()} during ${during}`);
        }
        throw error;
      }
    };

    void (async () => {
      await step("initialize", {
        protocolVersion: 1,
        clientCapabilities: AGY_HEADLESS_CLIENT_CAPABILITIES,
        clientInfo: { name: "mission-control-headless", version: "1" },
      }, "initialize");
      const session = asRecord(await step<unknown>("session/new", {
        cwd,
        mcpServers: [],
        ...(opts.systemPrompt !== undefined
          ? { _meta: { antigravity: { systemPrompt: { append: opts.systemPrompt } } } }
          : {}),
      }, "session/new")) ?? {};
      if (typeof session.sessionId !== "string" || !session.sessionId) throw new Error("agy opened no session");
      sessionId = session.sessionId;
      latestConfigOptions = configOptions(session);
      // A fresh private `--gemini-dir` starts in `default`, measured; asserted rather than assumed,
      // because `auto` and `accept-edits` approve calls without asking this runner.
      const modes = asRecord(session.modes);
      if (modes?.currentModeId !== AGY_HEADLESS_MODE) {
        await step("session/set_mode", { sessionId, modeId: AGY_HEADLESS_MODE }, "session/set_mode");
      }
      let modelId = typeof asRecord(session.models)?.currentModelId === "string"
        ? asRecord(session.models)!.currentModelId as string
        : "";
      const available = offeredModels(session);
      const normalized = opts.model
        ? normalizeHarnessModelSelection("gemini", opts.model, opts.effort ?? null)
        : { model: null, effort: opts.effort ?? null };
      const requestedModel = normalized.model && available.has(normalized.model)
        ? normalized.model
        : opts.model && available.has(opts.model)
          ? opts.model
          : null;
      // A Gemini CLI model id (`gemini-2.5-flash`) is not one agy offers, and agy answers it with
      // `-32602 Unknown model ID`. Until the job catalog lists agy's own ids, a model agy does not
      // offer runs on the account's default instead of failing every job that names one.
      if (requestedModel) {
        const switched = asRecord(await step<unknown>("session/set_model", { sessionId, modelId: requestedModel }, "session/set_model"));
        if (Array.isArray(switched?.configOptions)) {
          latestConfigOptions = configOptions(switched);
        }
        modelId = requestedModel;
      }
      const effectiveEffort = requestedModel ? normalized.effort : opts.effort ?? null;
      const level = thoughtLevel(
        latestConfigOptions,
        modelId,
        requestedModel !== null,
        effectiveEffort ? { ...opts, effort: effectiveEffort } : opts,
      );
      if (level) {
        await step("session/set_config_option", { sessionId, configId: "thought_level", value: level }, "session/set_config_option");
      }
      liveRun.assertCanStart();
      const answer = asRecord(await step<unknown>("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: prompt }],
      }, "session/prompt")) ?? {};
      answered = true;
      // The budget covers the generation; the close after it is already bounded on its own.
      timer.clear();
      const usage = agyPromptUsage(modelId, answer.usage);
      // Reported before any refusal below: a turn that answered nothing still spent.
      report(sessionId || randomUUID(), usage ? [usage] : []);
      // Best effort, and bounded: the answer is already in hand, and an agy that never
      // acknowledges the close must not hold the run until its budget reports a timeout.
      await boundedWait(client.request("session/close", { sessionId }).catch(() => {}), SESSION_CLOSE_WAIT_MS);
      return { answer, usage };
    })().then(
      ({ answer, usage }) => settle(() => {
        const text = replyText(turn);
        const stop = typeof answer.stopReason === "string" ? answer.stopReason : "";
        // The quota refusal is not an error frame: it is a warning streamed as the reply, on an
        // ordinary `end_turn`, with no usage (`spike-findings.md` answer 15).
        if (!usage && QUOTA_REFUSAL.test(text)) {
          reject(new ProviderFailure(`agy: ${safeFailureText(text)}`, "usage_limit_reached", "token_exhausted"));
          return;
        }
        if (stop === "max_turn_requests") {
          reject(new ProviderFailure("agy ended the turn at its request limit", null, "turn_limit"));
          return;
        }
        if (stop === "max_tokens") {
          reject(new ProviderFailure("agy ended the turn at its output limit", "max_output_tokens", "token_exhausted"));
          return;
        }
        if (stop === "refusal" || stop === "cancelled") {
          reject(new Error(`agy ended the turn without an answer (${stop})`));
          return;
        }
        if (!text) {
          reject(new Error("gemini returned an empty response"));
          return;
        }
        resolve(text);
      }),
      (error: unknown) => settle(() => reject(error instanceof Error ? error : new Error(String(error)))),
    );
  });
}
