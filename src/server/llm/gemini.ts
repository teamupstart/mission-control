import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { locateExecutable } from "../executables/locator.ts";
import { candidateGeminiProjectDirs, geminiProjectHash, geminiTmpDir } from "../harness/gemini/transcript.ts";
import { killLiveGeminiSdkRuns, runGeminiSdkOneShot, type GeminiGenAiDeps } from "./gemini-sdk.ts";
import { DEFAULT_GEMINI_TRANSPORT, grantRefusal, type GeminiTransport } from "@shared/llm.ts";
import type { LlmRunOptions, LlmRunner, LlmStructuredOutputSpec } from "@shared/llm.ts";
import {
  GEMINI_PRICE_VERSION,
  estimateGeminiCostUsd,
  normalizeGeminiTokenUsage,
} from "@shared/gemini-pricing.ts";
import type { LlmSpendModelUsage, LlmSpendReport } from "@shared/llm-spend.ts";
import { reportLlmSpend, spendReportIsRecordable } from "./spend.ts";
import { ProviderFailure, type ProviderFailureKind } from "./provider-failure.ts";
import { isGeminiUnsupportedAccountText } from "../harness/gemini/auth-diagnosis.ts";
import { setAwakeTimeout } from "../host-suspend.ts";
import { liveRun } from "../live-run.ts";
import {
  agentSubprocessEnv,
  cleanupAgentSubprocessEnv,
  dropPaneIdentityEnv,
} from "../agent-subprocess-env.ts";

// Process-local, and a function pointer rather than a direct `geminiTransportChoice` call, for
// the reasons `codex.ts` states beside its own: this module cannot import `./config.ts`
// without a cycle (config -> index -> gemini), and the separate Foreman worker installs the
// value it learns over HTTP so it stays a database non-reader. The fallback covers direct use
// before either process installs a resolver and must match the shipped default.
let resolveGeminiTransport: () => GeminiTransport = () => DEFAULT_GEMINI_TRANSPORT;
let geminiSdkDeps: GeminiGenAiDeps | undefined;

/** Install this process's per-call Gemini transport resolver, returning a restore hook. */
export function configureGeminiRunnerTransport(
  resolver: () => GeminiTransport,
  deps?: GeminiGenAiDeps,
): () => void {
  const previous = resolveGeminiTransport;
  const previousDeps = geminiSdkDeps;
  resolveGeminiTransport = resolver;
  geminiSdkDeps = deps;
  return () => {
    resolveGeminiTransport = previous;
    geminiSdkDeps = previousDeps;
  };
}

const DEFAULT_TIMEOUT_MS = Number(process.env.MISSION_GEMINI_TIMEOUT_MS || 120_000);
const FAILURE_DETAIL_MAX = 300;
/**
 * A server name no operator configures, passed as the only allowed MCP server.
 *
 * `--allowed-mcp-server-names` is an allowlist: naming one server that does not exist leaves
 * none connected, so an MCP server in the operator's `~/.gemini/settings.json` cannot hand a
 * headless run a tool.
 */
export const GEMINI_HEADLESS_NO_MCP = "mission-control-headless-none";

/**
 * Where every headless run spawns: one dedicated, empty directory.
 *
 * Gemini CLI scopes its workspace (and its chat files) to the working directory. A shared
 * directory like `tmpdir()` would put other programs' files inside that workspace and mix
 * our chat files with anyone else's; a directory only these runs use keeps the workspace
 * empty and the litter sweep exact. Derived once, here, so the cwd a run spawns in and the
 * directory `litter` sweeps cannot drift apart (the lesson `goal/prune.ts` records for Claude).
 */
export function geminiHeadlessCwd(): string {
  return join(tmpdir(), "mission-control-gemini-headless");
}

/**
 * The settings every headless run is pinned to, applied at system-settings precedence so
 * nothing in the operator's user or project settings can widen it.
 *
 * `tools.core: []` is Gemini CLI's built-in tool ALLOWLIST, empty: no file, shell, web or
 * memory tool is registered. `tools.exclude` repeats the denial by name in case a CLI
 * version treats an empty allowlist as unset. The run answers from the prompt alone, which
 * is the contract every tool-less caller relies on to put untrusted transcript text in it.
 */
export const GEMINI_HEADLESS_TOOL_POSTURE = {
  core: [] as string[],
  exclude: [
    "run_shell_command",
    "write_file",
    "replace",
    "read_file",
    "read_many_files",
    "list_directory",
    "glob",
    "search_file_content",
    "web_fetch",
    "google_web_search",
    "save_memory",
    "write_todos",
  ],
} as const;

/** The platform's default Gemini CLI system settings file, which the override replaces. */
function defaultSystemSettingsPath(): string {
  if (process.platform === "darwin") return "/Library/Application Support/GeminiCli/settings.json";
  if (process.platform === "win32") return "C:\\ProgramData\\gemini-cli\\settings.json";
  return "/etc/gemini-cli/settings.json";
}

/**
 * The administrator's system settings, read the way Gemini CLI reads them (comments allowed).
 *
 * Fails CLOSED: only a file that does not exist reads as no policy. An unreadable or malformed
 * file throws, because our override replaces the real file outright, and silently writing `{}`
 * in its place would run the CLI without whatever the administrator enforced there.
 */
function readSettingsObject(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`cannot read the Gemini CLI system settings (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
  if (!text.trim()) return {};
  const errors: ParseError[] = [];
  const parsed = parseJsonc(text, errors, { allowTrailingComma: false }) as unknown;
  if (errors.length > 0 || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("the Gemini CLI system settings are not a valid JSON object; refusing to run without them");
  }
  return parsed as Record<string, unknown>;
}

/**
 * The system settings a headless run sees: the administrator's, with the tool posture on top.
 *
 * Pointing `GEMINI_CLI_SYSTEM_SETTINGS_PATH` at our own file stops Gemini CLI reading the
 * machine's real system settings, which can hold an administrator's policy (an enforced
 * auth type, for example). So that file is read and kept, and only `tools` is overridden.
 */
export function geminiHeadlessSettings(existing: Record<string, unknown>): Record<string, unknown> {
  const tools = existing.tools && typeof existing.tools === "object" && !Array.isArray(existing.tools)
    ? existing.tools as Record<string, unknown>
    : {};
  const hooksConfig = existing.hooksConfig && typeof existing.hooksConfig === "object" && !Array.isArray(existing.hooksConfig)
    ? existing.hooksConfig as Record<string, unknown>
    : {};
  return {
    ...existing,
    tools: { ...tools, ...GEMINI_HEADLESS_TOOL_POSTURE },
    // `hooksConfig.enabled` is Gemini CLI's canonical switch for the whole hooks system. A user
    // or project hook is a shell command that runs on lifecycle events and receives the prompt,
    // which here is untrusted transcript text; system settings merge last, so this wins.
    hooksConfig: { ...hooksConfig, enabled: false },
  };
}

function headlessEnv(systemPrompt: string | undefined): NodeJS.ProcessEnv {
  // Read before the disposable home exists, so a refusal leaves nothing behind.
  const systemSettingsPath = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH?.trim() || defaultSystemSettingsPath();
  const existing = readSettingsObject(systemSettingsPath);
  const env: NodeJS.ProcessEnv = agentSubprocessEnv(process.env);
  try {
    populateHeadlessEnv(env, systemSettingsPath, existing, systemPrompt);
  } catch (error) {
    // The caller only cleans up an env it received; one that failed half-written is ours.
    cleanupAgentSubprocessEnv(env);
    throw error;
  }
  return env;
}

function populateHeadlessEnv(
  env: NodeJS.ProcessEnv,
  systemSettingsPath: string,
  existing: Record<string, unknown>,
  systemPrompt: string | undefined,
): void {
  env.MISSION_HEADLESS = "1";
  dropPaneIdentityEnv(env);
  // Written inside the run's disposable state home, which `cleanupAgentSubprocessEnv` removes.
  const stateHome = env.MISSION_HOME!;
  const settingsPath = join(stateHome, "gemini-system-settings.json");
  writeFileSync(settingsPath, JSON.stringify(geminiHeadlessSettings(existing)), { encoding: "utf8", mode: 0o600 });
  env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = settingsPath;
  // Gemini CLI looks for `system-defaults.json` BESIDE the system settings file unless told
  // otherwise. Moving the settings into the state home would silently drop the administrator's
  // defaults, so the original location is pinned unless the operator already chose one.
  if (!env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH?.trim()) {
    env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH = join(dirname(systemSettingsPath), "system-defaults.json");
  }
  // A caller's system prompt REPLACES the CLI's own (`LlmRunOptions.systemPrompt`), and
  // `GEMINI_SYSTEM_MD` is Gemini CLI's switch for exactly that: the file becomes the system
  // prompt. Without one, any inherited value is dropped so the operator's own override for
  // their interactive sessions does not reach the app's bookkeeping calls.
  delete env.GEMINI_SYSTEM_MD;
  if (systemPrompt !== undefined) {
    const systemPath = join(stateHome, "gemini-system.md");
    writeFileSync(systemPath, systemPrompt, { encoding: "utf8", mode: 0o600 });
    env.GEMINI_SYSTEM_MD = systemPath;
  }
}

const live = new Set<ReturnType<typeof spawn>>();
/** Runs this process killed; see the same register in `codex.ts` for why exit status lies. */
const killedRuns = new WeakSet<ReturnType<typeof spawn>>();

function killTree(child: ReturnType<typeof spawn>): void {
  killedRuns.add(child);
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function killLiveGeminiRuns(): void {
  for (const child of live) killTree(child);
  live.clear();
  // The SDK transport's in-flight requests are held by abort handle, not by pid.
  killLiveGeminiSdkRuns();
}

let exitHooked = false;
function hookExitOnce(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", killLiveGeminiRuns);
}

/** One headless run's parsed `--output-format json` envelope. */
export interface GeminiEnvelope {
  response: string | null;
  sessionId: string;
  models: LlmSpendModelUsage[];
  error: { type: string; message: string; code: number | string | null } | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The JSON object in a stream that may carry a stray line before it. Null when there is none. */
function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    // A CLI warning printed before the envelope: read from the first line that opens an object.
    const start = trimmed.search(/^\{/m);
    if (start <= 0) return null;
    try {
      return asRecord(JSON.parse(trimmed.slice(start)));
    } catch {
      return null;
    }
  }
}

/**
 * Read `gemini -p --output-format json`'s one envelope: the reply, the session, the usage.
 *
 * `stats.models` is keyed by model and can hold more than one: Gemini CLI may make utility
 * calls on a smaller model inside one run, and each is spent. Every entry with token counts
 * becomes a row, priced as the model that actually ran it.
 */
export function readGeminiEnvelope(text: string): GeminiEnvelope | null {
  const body = parseJsonObject(text);
  if (!body) return null;
  const models: LlmSpendModelUsage[] = [];
  const byModel = asRecord(asRecord(body.stats)?.models) ?? {};
  for (const [modelId, entry] of Object.entries(byModel)) {
    const tokens = asRecord(asRecord(entry)?.tokens);
    if (!tokens) continue;
    const split = normalizeGeminiTokenUsage({
      promptTokenCount: tokens.prompt,
      candidatesTokenCount: tokens.candidates ?? 0,
      thoughtsTokenCount: tokens.thoughts ?? 0,
      cachedContentTokenCount: tokens.cached ?? 0,
    });
    if (split) models.push({ modelId, reportedCostUsd: null, ...split });
  }
  const error = asRecord(body.error);
  return {
    response: typeof body.response === "string" ? body.response : null,
    sessionId: typeof body.session_id === "string" ? body.session_id : typeof body.sessionId === "string" ? body.sessionId : "",
    models,
    error: error
      ? {
          type: typeof error.type === "string" ? error.type : "",
          message: typeof error.message === "string" ? error.message : "",
          code: typeof error.code === "number" || typeof error.code === "string" ? error.code : null,
        }
      : null,
  };
}

/** One bounded, single-line diagnostic. Never the reply text, which may repeat the prompt. */
function safeFailureText(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, FAILURE_DETAIL_MAX);
}

/**
 * Turn the CLI's named error into a provider failure, or null when it reported none.
 *
 * Read only from the envelope's `error` object - the CLI's own diagnostic - and never from
 * `response`, which is model text and may quote an operator brief. Input, configuration and
 * cancellation errors are the local run's, not the provider's, and stay ordinary errors.
 */
function geminiProviderFailure(envelope: GeminiEnvelope | null): Error | null {
  const error = envelope?.error;
  if (!error || !error.message.trim()) return null;
  if (/input|config|sandbox|cancel/i.test(error.type)) {
    return new Error(`gemini failed (${safeFailureText(error.type) || "error"}): ${safeFailureText(error.message)}`);
  }
  const kind: ProviderFailureKind | undefined = /turn ?limit/i.test(error.type) ? "turn_limit" : undefined;
  return new ProviderFailure(error.message, geminiUnauthenticated(error) ? "unauthenticated" : null, kind);
}

/**
 * Whether the envelope says the CLI has no usable sign-in. Most such errors name it in their
 * type (`FatalAuthenticationError`); two do not. With no sign-in method at all Gemini CLI exits
 * 41 with a plain `"type": "Error"` and "Please set an Auth method ..." (scout T2), and Google's
 * refusal of a personal account names it only in the message. Neither clears on a retry.
 */
function geminiUnauthenticated(error: NonNullable<GeminiEnvelope["error"]>): boolean {
  return /auth/i.test(error.type)
    || /\bplease set an auth method\b/i.test(error.message)
    || isGeminiUnsupportedAccountText(error.message);
}

function geminiFailure(stdout: string, stderr: string, how: string | number | null): Error {
  // Gemini CLI writes its JSON error envelope to stdout or stderr depending on version.
  const envelope = readGeminiEnvelope(stdout) ?? readGeminiEnvelope(stderr);
  const provider = geminiProviderFailure(envelope);
  if (provider) return provider;
  const detail = envelope?.error?.message || (envelope ? "" : stderr);
  return new Error(`gemini exited ${how}: ${safeFailureText(detail) || "no provider failure detail"}`);
}

/** Report one finished, attributed run. Tokens only; the daemon values them (`price`). */
function reportGeminiSpend(opts: LlmRunOptions, runId: string, models: LlmSpendModelUsage[]): void {
  if (!opts.role || !runId || models.length === 0) return;
  const report: LlmSpendReport = { role: opts.role, runner: "gemini", runId, ts: Date.now(), models };
  if (spendReportIsRecordable(report)) reportLlmSpend(report);
}

function refuseUnsupported(opts: LlmRunOptions): void {
  if (opts.grant) {
    const refusal = grantRefusal(geminiRunner.sandbox, opts.grant);
    throw new Error(`gemini runner refused the tool grant: ${refusal ?? "unsupported grant"}`);
  }
  // Neither transport can continue a conversation by id yet. A fresh `capture` is simply
  // never called, so a correction re-asks in full; a `resume` would be a silent fresh turn.
  if (opts.reviewConversation?.resume) {
    throw new Error("The Gemini runner cannot resume a review conversation");
  }
}

async function runHeadless(prompt: string, opts: LlmRunOptions): Promise<string> {
  // Images go only through the SDK transport. The CLI attaches files through its own read
  // tool, which every headless run has switched off, so an image list would be silently
  // dropped - worse than refusing.
  if (opts.images && opts.images.length > 0) {
    throw new Error("The Gemini headless transport cannot attach images. Switch the Gemini transport to sdk in Settings > Models to send image evidence.");
  }
  const executable = await locateExecutable("gemini", opts.signal);
  opts.signal?.throwIfAborted();
  if (!executable) throw new Error('agent binary "gemini" not found in the executable environment');
  const cwd = geminiHeadlessCwd();
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const envelope = await new Promise<GeminiEnvelope>((resolve, reject) => {
    const args = [
      // `-p` with an empty string selects non-interactive mode; the prompt itself arrives on
      // stdin, which Gemini CLI prepends to it, so it never appears in argv or `ps`.
      "-p", "",
      "--output-format", "json",
      // No extension and no MCP server may contribute a tool or a context file.
      "--extensions", "none",
      "--allowed-mcp-server-names", GEMINI_HEADLESS_NO_MCP,
    ];
    if (opts.model) args.push("--model", opts.model);
    // Never `--resume`: every call starts from an empty context (`LlmRunner` contract).
    let env: NodeJS.ProcessEnv;
    try {
      env = headlessEnv(opts.systemPrompt);
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      liveRun.assertCanStart();
      child = spawn(executable.path, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env, detached: true });
    } catch (error) {
      cleanupAgentSubprocessEnv(env);
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    hookExitOnce();
    live.add(child);
    let out = "";
    let err = "";
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      timer.clear();
      opts.signal?.removeEventListener("abort", onAbort);
      live.delete(child);
      cleanupAgentSubprocessEnv(env);
    };
    const onAbort = (): void => {
      killTree(child);
      done();
      reject(new Error("gemini headless run aborted"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    // Awake time, not wall time (see `host-suspend.ts`).
    const timer = setAwakeTimeout(() => {
      killTree(child);
      done();
      reject(new Error("gemini headless run timed out"));
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => (out += d));
    child.stderr!.on("data", (d: string) => (err += d));
    child.stdin!.on("error", () => {});
    child.on("error", (e) => {
      done();
      reject(e);
    });
    // A killed run settles on `exit`, not `close`: a grandchild outside the group can hold
    // the pipes open forever. See the same handler in `codex.ts`.
    child.on("exit", (code, signal) => {
      if (settled) return;
      const killed = killedRuns.has(child);
      if (signal === null && !killed) return;
      done();
      reject(geminiFailure(out, err, signal ?? (killed ? "on shutdown" : code)));
    });
    child.on("close", (code) => {
      done();
      if (code !== 0) {
        reject(geminiFailure(out, err, code));
        return;
      }
      const parsed = readGeminiEnvelope(out);
      if (!parsed) {
        reject(new Error("gemini returned no JSON envelope"));
        return;
      }
      if (parsed.error) {
        reject(geminiFailure(out, err, code));
        return;
      }
      resolve(parsed);
    });
    child.stdin!.end(prompt);
  });
  // Reported before the empty-reply check: a run that answered nothing still spent.
  reportGeminiSpend(opts, envelope.sessionId || randomUUID(), envelope.models);
  const text = envelope.response?.trim() ?? "";
  if (!text) throw new Error("gemini returned an empty response");
  return text;
}

async function runGemini(prompt: string, opts: LlmRunOptions = {}): Promise<string> {
  refuseUnsupported(opts);
  // Resolved per call so a Settings edit reaches the next run rather than the next restart.
  if (resolveGeminiTransport() === "sdk") {
    // Spend is reported by the SDK call itself, before its blocked and empty-reply checks.
    const result = await runGeminiSdkOneShot(prompt, opts, geminiSdkDeps, (runId, models) =>
      reportGeminiSpend(opts, runId, models));
    return result.text.trim();
  }
  return runHeadless(prompt, opts);
}

const SDK_STRUCTURED_OUTPUT: LlmStructuredOutputSpec = { guaranteesInputShape: true };

/**
 * Where headless runs leave their chat files, so the sweeper can find them.
 *
 * Gemini CLI records every session, `-p` included, under `~/.gemini/tmp/<project>/chats`, and
 * offers no switch to skip it. The project directory is the hash of the run's (resolved) cwd,
 * or a newer CLI's named directory carrying a `.project_root` marker for it; either way it is
 * the dedicated `geminiHeadlessCwd()`, which nothing but these runs uses. Every matching
 * directory is returned: a CLI upgrade leaves the old layout's chats behind beside the new
 * one's, and sweeping only the first would strand whichever came second.
 */
function headlessChatDirs(): string[] {
  const cwd = geminiHeadlessCwd();
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {
    // Never created yet: no run has happened, and a wrong-but-absent dir prunes nothing.
  }
  const tmp = geminiTmpDir();
  const existing = candidateGeminiProjectDirs(real, tmp)
    .map((dir) => join(dir, "chats"))
    .filter((dir) => existsSync(dir));
  return existing.length > 0 ? existing : [join(tmp, geminiProjectHash(real), "chats")];
}

/**
 * Gemini as a provider of the app's offline calls.
 *
 * `headless` (default) runs the operator's signed-in `gemini` CLI with every tool, extension
 * and MCP server switched off, in an empty dedicated directory, from an empty context. `sdk`
 * makes one stateless `@google/genai` request. Neither can bound a tool grant, so `sandbox`
 * is null and GitHub Inspector grants are refused (`grantRefusal`) rather than approximated
 * in the prompt; lifting that needs Gemini CLI's policy engine proven against `denyPaths`.
 */
export const geminiRunner: LlmRunner = {
  id: "gemini",
  label: "Gemini",

  run: runGemini,

  /**
   * Value a run at the same Standard API rates an interactive Gemini session is valued at -
   * the shared table, not a second one. An unverified model id lands unpriced, never free.
   */
  price(usage) {
    const costUsd = estimateGeminiCostUsd(usage.modelId || null, usage);
    if (costUsd === null) return null;
    return { costUsd, basis: "api-equivalent", pricingVersion: GEMINI_PRICE_VERSION };
  },

  runInThread: null,
  /**
   * Per call, like the transport it depends on: only the SDK sends `responseJsonSchema`, so
   * only it can promise the reply's shape. The headless CLI has no schema flag, and claiming
   * a guarantee there would cost callers the JSON re-prompt they still need.
   */
  get structuredOutput(): LlmStructuredOutputSpec | null {
    return resolveGeminiTransport() === "sdk" ? SDK_STRUCTURED_OUTPUT : null;
  },
  sandbox: null,
  // Both spellings: older CLIs write one JSON document per session, newer ones JSON Lines.
  litter: { dir: headlessChatDirs, ext: [".jsonl", ".json"] },
  killLiveRuns: killLiveGeminiRuns,
};
