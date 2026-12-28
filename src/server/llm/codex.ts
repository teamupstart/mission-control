import { FORM_RUN_REPLY_LIMIT, privateFormFailure, probeFormSubscription, type FormSubscriptionAccount } from "./form-subscription.ts";
import { codexSystemSandboxArgs } from "../harness/codex/sdk.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../util/exec.ts";
import { parseReplyObject } from "./structured.ts";
import { locateExecutable } from "../executables/locator.ts";
import { processLifetime } from "../platform/process-lifetime.ts";
import { killLiveCodexSdkRuns, runCodexSdkOneShot, withSystemPrompt, type CodexSdkDeps } from "./codex-sdk.ts";
import { DEFAULT_CODEX_TRANSPORT, type CodexTransport } from "@shared/llm.ts";
import { codexTokenSplit } from "../harness/codex/usage.ts";
import { estimateStandardApiUsage } from "../harness/codex/pricing.ts";
import { grantRefusal } from "@shared/llm.ts";
import { reportLlmSpend, spendReportIsRecordable } from "./spend.ts";
import { validateLlmImages } from "./images.ts";
import { finishReviewConversation } from "./review-conversation.ts";
import { ProviderFailure } from "./provider-failure.ts";
import { setAwakeTimeout } from "../host-suspend.ts";
import { liveRun } from "../live-run.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import type { LlmRunOptions, LlmRunner } from "@shared/llm.ts";
import { reviewCorrectionSpendId, spendContextOf, type LlmSpendReport } from "@shared/llm-spend.ts";
import {
  agentSubprocessEnv,
  cleanupAgentSubprocessEnv,
  dropPaneIdentityEnv,
} from "../agent-subprocess-env.ts";

// Process-local, and a function pointer rather than a direct `codexTransportChoice` call,
// for the two reasons `claude.ts` states beside its own: this module cannot import
// `./config.ts` without a cycle (config -> index -> codex), and the separate Foreman worker
// installs the value it learns over HTTP so it stays a database non-reader. The fallback
// covers direct use before either process installs a resolver and must match the shipped
// default.
let resolveCodexTransport: () => CodexTransport = () => DEFAULT_CODEX_TRANSPORT;
let codexSdkDeps: CodexSdkDeps | undefined;

/** Install this process's per-call Codex transport resolver, returning a restore hook. */
export function configureCodexRunnerTransport(
  resolver: () => CodexTransport,
  deps?: CodexSdkDeps,
): () => void {
  const previous = resolveCodexTransport;
  const previousDeps = codexSdkDeps;
  resolveCodexTransport = resolver;
  codexSdkDeps = deps;
  return () => {
    resolveCodexTransport = previous;
    codexSdkDeps = previousDeps;
  };
}
const DEFAULT_TIMEOUT_MS = Number(process.env.MISSION_CODEX_TIMEOUT_MS || 120_000);
const FAILURE_DETAIL_MAX = 300;
const live = new Set<ChildProcess>();
/** Schema directories whose runs have not finished, including during synchronous shutdown. */
const liveRunDirs = new Set<string>();

function headlessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = agentSubprocessEnv(process.env, { loopbackAccess: true });
  env.MISSION_HEADLESS = "1";
  dropPaneIdentityEnv(env);
  return env;
}

/**
 * Runs this process killed, whose settlement is a shutdown rather than an exit status.
 *
 * A group kill is not guaranteed to end the process we spawned. `codex` is a launcher, and
 * the fake one this repository tests against is a shell: when the signal reaches the
 * foreground child first, the shell can survive the race, report `Killed: 9` for that child
 * and RUN ON to the end of its script - exiting 0, with a full event stream on stdout. A
 * runner that decides "killed" from the exit status alone reads that as a completed run and
 * resolves, so a review that shutdown cancelled comes back looking like a review that
 * finished. Whether the process dies by signal or limps to a clean exit is a race; that a
 * killed run never resolves must not be.
 */
const killedRuns = new WeakSet<ChildProcess>();

function killTree(child: ChildProcess): void {
  killedRuns.add(child);
  processLifetime.killTree(child);
}

function killLiveCodexRuns(): void {
  for (const child of live) killTree(child);
  live.clear();
  // The SDK transport's in-flight turns are children too, held by abort handle rather than
  // by pid. A shutdown that killed only the spawned set would leave them running.
  killLiveCodexSdkRuns();
  // Foreman's SIGINT/SIGTERM path exits synchronously after killing live model runs, so a
  // promise's `finally` is not guaranteed to run. Sweep the exact directories minted by
  // `materializeCodexInput` here as well; its ordinary cleanup is idempotent with this path.
  for (const dir of liveRunDirs) rmSync(dir, { recursive: true, force: true });
  liveRunDirs.clear();
}

let exitHooked = false;
function hookExitOnce(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", killLiveCodexRuns);
}

/**
 * Read the `--json` event stream: the model's final text, and what the turn cost.
 *
 * `codex exec` without `--json` prints a human transcript - a banner naming the workdir and
 * model, the prompt echoed back, the reply, and a `tokens used` line - and this runner used
 * to hand that whole thing to its caller, leaving `parseModelJson` to find the JSON inside
 * it. `--json` replaces that with one object per event, which is both a stricter answer
 * (the reply arrives as a string field, so a reply that happens to contain the banner's
 * words cannot confuse the extraction) and the only place the token counts exist in a
 * machine-readable form at all. That second half is why the flag is here: `--ephemeral`
 * writes no rollout file, so the usage poller that accounts for interactive Codex sessions
 * has nothing to read, and this stream is the run's only account of itself.
 *
 * The LAST `agent_message` wins. A turn can emit several items - reasoning, tool calls,
 * intermediate messages - and the final assistant message is the answer; taking the first
 * would return a preamble.
 *
 * `turn.completed` is likewise last-wins rather than summed, and that is safe HERE for a
 * reason worth stating before someone changes it: this runner spawns with
 * `features.shell_tool=false` and `features.unified_exec=false` and refuses every tool
 * grant, so one `codex exec` is one prompt and exactly one turn. If a future change grants
 * this runner tools, a run could complete several turns and the usage would need
 * accumulating - and whether these payloads are per-turn or cumulative has to be settled
 * first, because guessing wrong silently halves or doubles every headless row.
 *
 * Unparseable lines are skipped rather than fatal. This is a CLI's event stream, not a
 * protocol we control: a version that adds an event type, or writes a stray line to stdout,
 * must not fail a review that already succeeded.
 */
function readCodexEvents(stdout: string): {
  text: string;
  usage: Record<string, unknown> | null;
  threadId: string;
  completed: boolean;
} {
  let text = "";
  let usage: Record<string, unknown> | null = null;
  let threadId = "";
  let completed = false;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      threadId = event.thread_id;
    } else if (event.type === "turn.completed") {
      completed = true;
      if (event.usage && typeof event.usage === "object") usage = event.usage as Record<string, unknown>;
    } else if (event.type === "item.completed" && event.item && typeof event.item === "object") {
      const item = event.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string") text = item.text;
    }
  }
  return { text, usage, threadId, completed };
}

/** One bounded, single-line provider diagnostic, never an agent message or raw stream. */
function safeFailureText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, FAILURE_DETAIL_MAX);
}

/**
 * Read only Codex's explicit failure events from a failed `--json` stream.
 *
 * The stream can also contain `agent_message` text, which may repeat operator task briefs.
 * None of that is diagnostic material. Restricting this to the CLI's named error fields is
 * what lets a useful provider refusal survive without turning stdout into a prompt leak.
 */
function readCodexFailure(stdout: string): string {
  let reason = "";
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "error") {
      reason = safeFailureText(event.message);
      continue;
    }
    if (event.type === "turn.failed") {
      if (typeof event.error === "string") {
        reason = safeFailureText(event.error);
      } else if (event.error && typeof event.error === "object") {
        reason = safeFailureText((event.error as Record<string, unknown>).message);
      }
    }
  }
  return reason;
}

function codexFailureDetail(stdout: string, stderr: string): string {
  const event = readCodexFailure(stdout);
  // A named JSON failure event is the provider's diagnostic. Prefer it outright rather
  // than appending stderr, which is less structured and could contain unrelated process
  // output. Bounded stderr remains useful when Codex dies before emitting any event.
  return event || safeFailureText(stderr) || "no provider failure detail";
}

function codexProviderFailure(stdout: string): ProviderFailure | null {
  for (const line of stdout.split("\n").reverse()) {
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      if (event.type !== "turn.failed") continue;
      const error = event.error;
      const message = typeof error === "string" ? error
        : error && typeof error === "object" ? (error as Record<string, unknown>).message : null;
      if (typeof message === "string" && message.trim()) return new ProviderFailure(message);
    } catch {
      // Incomplete JSON is a local transport failure, not a provider response.
    }
  }
  return null;
}

function codexPrivateFailure(stdout: string, stderr: string, code: number | null): Error | null {
  for (const line of stdout.split("\n").reverse()) {
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      if (event.type !== "turn.failed") continue;
      const error = event.error;
      if (typeof error === "string") return privateFormFailure(error);
      if (!error || typeof error !== "object") return privateFormFailure("");
      const detail = error as Record<string, unknown>;
      return privateFormFailure(typeof detail.message === "string" ? detail.message : "",
        null, detail.status, detail.resetAt);
    } catch {
      // Ignore unrelated CLI output.
    }
  }
  return code === 0 ? null : privateFormFailure(readCodexFailure(stdout) || stderr);
}

interface MaterializedInput {
  path: string;
  cleanup(): void;
}

/** Give `codex exec` a schema file whose lifetime is exactly one run. */
function materializeCodexInput(name: string, value: Record<string, unknown>): MaterializedInput {
  const dir = mkdtempSync(join(tmpdir(), "mission-codex-input-"));
  const path = join(dir, name);
  try {
    writeFileSync(path, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  liveRunDirs.add(dir);
  return {
    path,
    // `dir` is a unique directory minted above and contains only the file this function
    // wrote. Never broaden this to the shared temp directory or a caller-provided path.
    cleanup: () => {
      liveRunDirs.delete(dir);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Bundled Luna includes apply_patch and can force code mode independently of the feature flags.
 * Read its installed catalog without inference, then pin only the selected model with those
 * capabilities removed. Failure to load this catalog excludes the transport for the turn.
 */
async function privateCodexCatalog(account: FormSubscriptionAccount, model: string, signal: AbortSignal) {
  const result = await run(account.executable, ["debug", "models", "--bundled"], {
    signal, cwd: tmpdir(), env: account.env, timeoutMs: 2_000, maxBuffer: 2 * 1024 * 1024, input: "",
  });
  signal.throwIfAborted();
  const catalog = result.code === 0 && !result.outcomeUnknown ? parseReplyObject(result.stdout)?.models : null;
  const entry = Array.isArray(catalog) ? catalog.find(value => value?.slug === model) : null;
  if (!entry) throw new Error("Codex form model has no bundled tool profile");
  return materializeCodexInput("form-model.json", {
    models: [{
      ...entry,
      base_instructions: "Return the form patch requested in the user message.",
      model_messages: null,
      shell_type: "disabled",
      apply_patch_tool_type: null,
      tool_mode: "direct",
      experimental_supported_tools: [],
    }],
  });
}

function privateCodexArgs(catalog: MaterializedInput): string[] {
  const dir = dirname(catalog.path);
  const config = [
    'forced_login_method="chatgpt"', 'model_provider="openai"', "mcp_servers={}",
    "agents.enabled=false", "analytics.enabled=false", "feedback.enabled=false",
    "tools.update_plan.enabled=false", "tools.experimental_request_user_input.enabled=false",
    "include_environment_context=false", "project_doc_max_bytes=0", "skills.include_instructions=false",
    'history.persistence="none"', "features.skip_host_skill_discovery=true",
    `log_dir=${JSON.stringify(dir)}`, `model_catalog_json=${JSON.stringify(catalog.path)}`,
    ...["view_image", "image_generation", "goals", "sleep_tool", "hooks", "skill_search",
      "code_mode", "code_mode_only", "tool_suggest", "memories", "send_message_to_user_async",
      "current_time_reminder", "token_budget", "runtime_metrics", "step_model_switching"].map(name => `features.${name}=false`),
  ];
  return [...codexSystemSandboxArgs(), ...config.flatMap(value => ["-c", value])];
}

/**
 * Report the usage of one finished, attributed turn.
 *
 * Tokens only, never a dollar figure: Codex reports no cost, so `reportedCostUsd` is null
 * and the daemon values these rows itself against the versioned price snapshot in
 * `harness/codex/pricing.ts`. That is the difference the ledger records as
 * `api-equivalent` rather than `reported`, and it is why an unrecognised model id lands as
 * honestly unpriced instead of as zero.
 *
 * The model is the one we ASKED for, because the event stream names none. That is sound
 * here and only here: every headless call site resolves an explicit model id before it
 * calls, so there is no default to be wrong about - but it is also why a run that omits
 * `opts.model` reports an empty id and prices as unknown rather than guessing.
 */
function reportCodexSpend(opts: LlmRunOptions, { threadId, usage }: Pick<ReturnType<typeof readCodexEvents>, "threadId" | "usage">): void {
  // The frozen review owns one correction even if the SDK reports a different thread afterward.
  const resumeId = opts.reviewConversation?.resume;
  const runId = resumeId ? reviewCorrectionSpendId(resumeId) : threadId;
  if (!opts.role || !runId || !usage) return;
  const split = codexTokenSplit(usage);
  if (!split) return;
  const report: LlmSpendReport = {
    role: opts.role,
    runner: "codex",
    runId,
    ts: Date.now(),
    models: [{ modelId: opts.model ?? "", reportedCostUsd: null, ...split }],
    ...spendContextOf(opts),
  };
  if (spendReportIsRecordable(report)) reportLlmSpend(report);
}

function codexRun(beforeTurn?: () => void, form?: { account: FormSubscriptionAccount; catalog: MaterializedInput }): LlmRunner["run"] {
  return async (prompt, opts = {}) => {
    const isolated = opts.isolated === true;
    const grant = opts.grant ?? null;
    if (isolated && (grant || opts.reviewConversation || (opts.images && opts.images.length > 0))) {
      throw new Error("codex runner refused isolated call with unsupported options");
    }
    const transport = form ? "exec" : resolveCodexTransport();
    if (isolated && transport !== "exec") {
      throw new Error("codex SDK transport cannot guarantee an isolated ephemeral call");
    }
    if (grant) {
      const refusal = grantRefusal(codexRunner.sandbox, grant);
      throw new Error(`codex runner refused the tool grant: ${refusal ?? "unsupported grant"}`);
    }
    const executable = form ? { path: form.account.executable } : await locateExecutable("codex", opts.signal);
    opts.signal?.throwIfAborted();
    if (!executable) throw new Error('agent binary "codex" not found in the executable environment');
    // The typed transport, when the operator has selected it. Resolved once per call before
    // executable discovery so admission and dispatch cannot diverge if Settings change mid-await.
    // It spawns the SAME binary (see `codex-sdk.ts`), so this is a choice about how the reply is
    // parsed, never about what is executed.
    if (transport === "sdk") {
      const sdk = await runCodexSdkOneShot(prompt, executable.path, opts, codexSdkDeps, beforeTurn);
      // A completed turn incurred its usage even if the thread check rejects its reply.
      reportCodexSpend(opts, sdk);
      finishReviewConversation(opts.reviewConversation, sdk.threadId);
      return sdk.text;
    }
    // Open and verify every image before schema materialization and, critically, before
    // the provider process is spawned. Empty and omitted lists preserve the former argv.
    const images = validateLlmImages(opts.images);
    const schema = opts.schema ? materializeCodexInput("output-schema.json", opts.schema) : null;
    try {
      const result = await new Promise<ReturnType<typeof readCodexEvents>>((resolve, reject) => {
        const args = [
          "exec",
          ...(opts.reviewConversation ? [] : ["--ephemeral"]),
          "--ignore-user-config",
          "--ignore-rules",
          "--skip-git-repo-check",
          "--sandbox", "read-only",
          "--color", "never",
          "-c", 'approval_policy="never"',
          "-c", "features.shell_tool=false",
          "-c", "features.unified_exec=false",
          ...(isolated ? [
            "-c", "mcp_servers={}",
            "-c", "agents.enabled=false",
            "-c", 'history.persistence="none"',
            "-c", "include_environment_context=false",
            "-c", "project_doc_max_bytes=0",
            "-c", "skills.include_instructions=false",
            "-c", "features.skip_host_skill_discovery=true",
            "-c", "features.hooks=false",
            "-c", "features.memories=false",
            "-c", "features.code_mode=false",
            "-c", "features.code_mode_only=false",
          ] : []),
          // Machine-readable events instead of the human transcript - see `readCodexEvents`.
          // Load-bearing for accounting: an `--ephemeral` run writes no rollout file, so this
          // stream is the only place its token usage is ever stated.
          "--json",
        ];
        if (form) args.push(...form.account.authArgs, ...privateCodexArgs(form.catalog));
        if (schema) args.push("--output-schema", schema.path);
        if (opts.model) args.push("--model", opts.model);
        // The interactive harness's own launch flag, so the two cannot spell effort differently.
        if (opts.effort) args.push(...(capabilitiesFor("codex").effort?.launchArgs(opts.effort) ?? []));
        // No reasoning pass at all: `none` is below every level `effort` offers, so it is its own
        // option rather than a `ThinkingLevel` a dispatch could pick.
        if (opts.thinking === "off") args.push("-c", 'model_reasoning_effort="none"');
        for (const image of images) args.push("--image", image.path);
        if (opts.reviewConversation?.resume) args.push("resume", opts.reviewConversation.resume);
        args.push("-");
        const env = form ? { ...form.account.env } : headlessEnv();
        const child = (() => {
          try {
            liveRun.assertCanStart();
            beforeTurn?.();
            return spawn(executable.path, args, {
              ...processLifetime.treeRootOptions,
              cwd: form ? dirname(form.catalog.path) : tmpdir(),
              stdio: ["pipe", "pipe", "pipe"],
              env,
            });
          } catch (error) {
            cleanupAgentSubprocessEnv(env);
            throw error;
          }
        })();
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
          reject(new Error("codex exec aborted"));
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        // Awake time, not wall time: a host that idle-sleeps mid-call must not spend the
        // call's whole budget while nothing ran (see `host-suspend.ts`).
        const timer = setAwakeTimeout(() => {
          killTree(child);
          done();
          reject(new Error("codex exec timed out"));
        }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        const cap = () => {
          if (!form || Buffer.byteLength(out) + Buffer.byteLength(err) <= FORM_RUN_REPLY_LIMIT) return;
          killTree(child);
          done();
          reject(new Error("Form subscription reply exceeds the limit"));
        };
        child.stdout.on("data", (d: string) => {
          if (settled) return;
          out += d;
          cap();
        });
        child.stderr.on("data", (d: string) => {
          if (settled) return;
          err += d;
          cap();
        });
        child.stdin.on("error", () => {});
        child.on("error", (e) => {
          done();
          reject(e);
        });
        // A run KILLED by a signal settles here rather than on `close`, and the difference is
        // the difference between a shutdown and a stall.
        //
        // `close` does not mean "the process ended", it means "the process ended AND nothing
        // still holds its stdio". `codex` is a launcher in front of a real binary, so a
        // grandchild that survives the signal - one that put itself in another process group,
        // which `killTree`'s group kill cannot reach - keeps these pipes open and `close`
        // never arrives. The run then sat until its own `timeoutMs` and reported a timeout for
        // work that was killed seconds earlier, which is both a wrong diagnosis and, on the
        // shutdown path, a hang.
        //
        // Only for a signal, or for a run this process killed. An ordinary exit keeps waiting
        // for `close`, because there the remaining stdio IS the answer and settling early
        // would truncate a large stdout. A killed run has no answer worth waiting for, and
        // its exit status is not evidence it was spared - see `killedRuns`.
        child.on("exit", (code, signal) => {
          if (settled) return;
          const killed = killedRuns.has(child);
          if (signal === null && !killed) return;
          done();
          const how = signal ?? (killed ? "on shutdown" : code);
          reject(form || isolated ? privateFormFailure("") :
            codexProviderFailure(out) ?? new Error(`codex exited ${how}: ${codexFailureDetail(out, err)}`));
        });
        child.on("close", (code) => {
          if (settled) return;
          done();
          if (form || isolated) {
            const failure = codexPrivateFailure(out, err, code);
            if (failure) {
              reject(failure);
              return;
            }
          }
          if (code !== 0) {
            reject(codexProviderFailure(out) ?? new Error(`codex exited ${code}: ${codexFailureDetail(out, err)}`));
            return;
          }
          const events = readCodexEvents(out);
          if (form && !events.completed) {
            reject(new Error("Form subscription stream ended before completion"));
            return;
          }
          // Reported BEFORE resolving, so the accounting cannot be skipped by a caller that
          // throws on the value - and after the exit check, so a failed spawn reports nothing.
          reportCodexSpend(opts, events);
          resolve(events);
        });
        if (form && opts.signal?.aborted) {
          onAbort();
          return;
        }
        child.stdin.end(withSystemPrompt(prompt, opts.systemPrompt));
      });
      finishReviewConversation(opts.reviewConversation, result.threadId);
      return result.text.trim();
    } finally {
      schema?.cleanup();
    }
  };
}

/**
 * A fresh, ephemeral `codex exec` invocation by default. A frozen Persona review
 * can capture its thread and explicitly resume it for an oversized correction. User configuration, project rules,
 * network access, writes, and approvals are disabled so embedded transcript text
 * cannot silently widen the run. Inspector grants are deliberately unsupported:
 * its diff remains in the prompt, but Codex cannot yet express Claude's exact
 * per-tool deny rules, so pretending to honour that grant would be unsafe.
 */
export const codexRunner: LlmRunner = {
  id: "codex",
  label: "Codex",

  run: codexRun(),
  withReviewResumeStart: codexRun,

  async prepareFormConversation(signal) {
    // This SDK constructs a persistent exec and offers no ephemeral turn option.
    if (resolveCodexTransport() !== "exec") return null;
    liveRun.assertCanStart();
    const account = await probeFormSubscription("codex", signal);
    if (!account || account === "signed-out") return account;
    return {
      credential: account.credential,
      async run(prompt, { schema: _schema, ...opts }) {
        // Codex strict schemas require all properties; a patch contains changed keys only.
        // The form service validates every reply against the live patch schema.
        // This subscription path does not run through the tracked observedRunner.
        liveRun.assertCanStart();
        using _operation = liveRun.track();
        const catalog = await privateCodexCatalog(account, opts.model, opts.signal);
        try {
          const text = await codexRun(undefined, { account, catalog })(prompt, { ...opts, role: "voice:form-fill" });
          return { text, model: opts.model };
        } finally {
          catalog.cleanup();
        }
      },
    };
  },

  /**
   * Value a headless run at the same Standard API rates an interactive Codex session is
   * valued at - the same function, not a second table.
   *
   * `estimateStandardApiUsage` is what the rollout poller already prices every interactive
   * request with, so a Foreman review and the session it reviewed are counted in the same
   * currency and against the same versioned snapshot. It declines an unrecognised model id
   * rather than guessing, which is why a run on a model this build has no verified rate for
   * lands as unpriced instead of as free.
   */
  price(usage) {
    const priced = estimateStandardApiUsage({
      identity: "",
      vendorCostUsd: null,
      ts: 0,
      modelId: usage.modelId || null,
      querySource: "main",
      input: usage.input,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      output: usage.output,
      reasoningOutput: usage.reasoningOutput,
    });
    if (!priced) return null;
    return {
      costUsd: priced.costUsd,
      basis: "api-equivalent",
      pricingVersion: priced.pricingVersion,
    };
  },

  runInThread: null,
  // `--output-schema` gives Codex the schema, but the fake CLI contract proves only the
  // argv and file lifecycle, not that every real CLI version exits nonzero on a mismatch.
  // Keep the provider-neutral parse retry until a real conformance test proves that stronger
  // promise; advertising it early would make malformed successful output less recoverable.
  structuredOutput: null,
  get isolatedCallSupported(): boolean {
    return resolveCodexTransport() === "exec";
  },
  sandbox: null,
  litter: null,
  killLiveRuns: killLiveCodexRuns,
};
