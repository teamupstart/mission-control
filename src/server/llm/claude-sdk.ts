import { FORM_RUN_REPLY_LIMIT, PRIVATE_CLAUDE_SETTINGS, claudeFormRateLimit, privateClaudeFailure, privateFormFailure, type FormSubscriptionAccount } from "./form-subscription.ts";
import { realpathSync } from "node:fs";
import { claudeInitVersion } from "../harness/claude/envelope.ts";
import { grantRefusal, type LlmRunOptions, type LlmToolGrant } from "@shared/llm.ts";
import { defaultClaudeSdkOneShotDeps } from "../harness/claude/sdk-deps.ts";
import type {
  ClaudeSdkMessage,
  ClaudeSdkOneShotDeps,
  ClaudeSdkUserMessage,
} from "../harness/claude/sdk-types.ts";
import { CLAUDE_AI_CONNECTORS_ENV, CLAUDE_DEFAULT_TIMEOUT_MS, HEADLESS_CWD } from "../claude-cli.ts";
import { CLAUDE_SANDBOX, claudeGrantDenyRules } from "./claude-grant.ts";
import { claudeImageUserMessage } from "./claude-input.ts";
import { validateLlmImages } from "./images.ts";
import { claudeProviderFailure, ProviderFailure } from "./provider-failure.ts";
import { cleanupAgentSubprocessEnv } from "../agent-subprocess-env.ts";
import { setAwakeTimeout } from "../host-suspend.ts";
import { liveRun, LiveRunDraining } from "../live-run.ts";

// One SDK query per app-owned call. Human sessions are owned by harness/claude/sdk.ts.

export interface ClaudeSdkOneShotResult {
  /** Model text, or the JSON encoding of provider-validated structured output. */
  text: string;
  /** The result frame retained for the shared Claude spend projection. */
  envelope: Record<string, unknown>;
  cliVersion?: string;
}

interface LiveRun {
  controller: AbortController;
  cancel(error: Error): void;
}

/** Controllers still capable of stopping an SDK-owned subprocess. */
const live = new Set<LiveRun>();

/** Abort every SDK one-shot this process started. */
export function killLiveClaudeSdkRuns(): void {
  for (const run of live) run.cancel(new Error("Claude Agent SDK run aborted"));
  live.clear();
}

let exitHooked = false;
function hookExitOnce(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", killLiveClaudeSdkRuns);
}

function diagnostic(error: unknown, stderr: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  const detail = stderr.trim().slice(0, 300);
  if (error instanceof ProviderFailure) {
    return new ProviderFailure(detail ? `${message}: ${detail}` : message, null, error.kind);
  }
  return new Error(detail ? `${message}: ${detail}` : message, { cause: error });
}

function resultFailure(frame: ClaudeSdkMessage): Error {
  const provider = claudeProviderFailure(frame as Record<string, unknown>);
  if (provider) return provider;
  const errors = Array.isArray(frame.errors)
    ? frame.errors.filter((one): one is string => typeof one === "string").join("; ")
    : "";
  const reason = typeof frame.terminal_reason === "string" ? frame.terminal_reason : "";
  const subtype = typeof frame.subtype === "string" ? frame.subtype : "error";
  const message = `Claude Agent SDK ${subtype}${reason ? ` (${reason})` : ""}${errors ? `: ${errors}` : ""}`;
  return subtype === "error_max_turns"
    ? new ProviderFailure(message, null, "turn_limit")
    : new Error(message);
}

/**
 * The answer this run produced: the structured value on a schema run, the text otherwise.
 *
 * A schema run reads `structured_output` and NOTHING ELSE, deliberately. Falling back to
 * `frame.result` when it is missing was considered and rejected on three counts. It could
 * not have saved the failure this module was fixed for - `error_max_turns` carries
 * `result: null`, and the success gate in the stream loop returns before this is ever
 * called on a failed frame. It would quietly turn `guaranteesInputShape` into a promise
 * sourced from prose scraping. And `parseModelJson`'s candidate ladder takes the widest
 * `{`...`}` span in the text, over prompts that embed untrusted child-session transcripts -
 * so a verdict-shaped object planted in a reviewed transcript becomes a candidate answer.
 * A missing structured output is a real failure and throwing degrades correctly.
 */
function resultText(frame: ClaudeSdkMessage, structured: boolean): string {
  if (structured) {
    if (!("structured_output" in frame)) {
      throw new Error("Claude Agent SDK returned no structured output");
    }
    const encoded = JSON.stringify(frame.structured_output);
    if (encoded === undefined) {
      throw new Error("Claude Agent SDK returned unencodable structured output");
    }
    return encoded;
  }
  if (typeof frame.result !== "string") {
    throw new Error("Claude Agent SDK result carried no text");
  }
  return frame.result;
}

/**
 * The inline flag settings EVERY one-shot carries, with or without a grant.
 *
 * `tools: []` governs built-in tools only. MCP tools arrive by a separate road, and one of
 * them ignores both `settingSources: []` and a missing `mcpServers`: the operator's claude.ai
 * account connectors (Gmail, Google Drive, Google Calendar, Claude Docs...), which the CLI
 * fetches from the logged-in account rather than from any settings file. Before this, the
 * model reading an untrusted diff or transcript was offered `mcp__claude_ai_Gmail__send_message`,
 * `Google_Drive__share_file` and `Google_Calendar__delete_event`, held back only by the
 * CLI's default permission denial. They also broke runs outright: the Claude Docs
 * connector's injected instructions make the model call `guide`, the call is denied, and
 * answering the denial needs a second turn that `maxTurns: 1` does not have.
 *
 * Three independent layers here close it, beside `CLAUDE_AI_CONNECTORS_ENV` in the
 * options' `env`. `disableClaudeAiConnectors` stops the fetch;
 * `strictMcpConfig` (in the options, with no `mcpServers`) admits no other MCP config
 * either; and the `mcp__*` deny rule removes any MCP tool that a future CLI routes around
 * the first two. A grant's path denials merge into the same payload, because the SDK takes
 * exactly one `settings` value.
 */
export function claudeOneShotSettings(grant: LlmToolGrant | null): string {
  return JSON.stringify({
    disableClaudeAiConnectors: true,
    permissions: {
      deny: [...(grant ? claudeGrantDenyRules(grant) : []), "mcp__*"],
    },
  });
}

async function* oneUserMessage(
  message: ClaudeSdkUserMessage,
): AsyncGenerator<ClaudeSdkUserMessage> {
  yield message;
}

/**
 * Run one fresh Claude call through one Agent SDK `query()`.
 *
 * The SDK still starts the operator's Claude Code binary. What changes here is the wire
 * protocol and cancellation authority, not the process or the account it bills.
 */
export async function runClaudeSdkOneShot(
  prompt: string,
  opts: LlmRunOptions = {},
  deps: ClaudeSdkOneShotDeps = defaultClaudeSdkOneShotDeps,
  form?: FormSubscriptionAccount,
): Promise<ClaudeSdkOneShotResult> {
  const grant = opts.grant ?? null;
  if (grant) {
    const refusal = grantRefusal(CLAUDE_SANDBOX, grant);
    // Validate again at the transport boundary, before resolving a binary or constructing
    // `query()`. `runClaudeSdkOneShot` is exported and a future caller must not be able to
    // bypass the runner's identical check and reach a partly-honoured grant.
    if (refusal) throw new Error(`Claude Agent SDK refused the tool grant: ${refusal}`);
  }
  if (
    opts.maxBudgetUsd !== undefined
    && (!Number.isFinite(opts.maxBudgetUsd) || opts.maxBudgetUsd <= 0)
  ) {
    throw new Error("Claude Agent SDK maxBudgetUsd must be a positive finite number");
  }
  // Validation opens and hashes every descriptor before the binary is resolved or a
  // provider query is constructed. Empty and omitted lists both leave the old string
  // prompt untouched.
  const isolated = opts.isolated === true;
  if (isolated && (grant || opts.reviewConversation || (opts.images && opts.images.length > 0))) {
    throw new Error("Claude Agent SDK refused isolated call with unsupported options");
  }
  const images = validateLlmImages(opts.images);

  opts.signal?.throwIfAborted();
  const controller = new AbortController();
  let cancelError: Error | null = null;
  let rejectCancelled: (error: Error) => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    rejectCancelled = reject;
  });
  const run: LiveRun = {
    controller,
    cancel(error) {
      if (cancelError) return;
      cancelError = error;
      controller.abort();
      rejectCancelled(error);
    },
  };
  const onAbort = (): void => run.cancel(new Error("Claude Agent SDK run aborted"));
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  live.add(run);
  hookExitOnce();

  const timeoutMs = opts.timeoutMs ?? CLAUDE_DEFAULT_TIMEOUT_MS;
  // Awake time, not wall time (see `host-suspend.ts`).
  const timer = setAwakeTimeout(() => {
    run.cancel(new Error("Claude Agent SDK one-shot timed out"));
  }, timeoutMs);

  let stderr = "";
  let subprocessEnv: NodeJS.ProcessEnv | undefined;
  const execute = async (): Promise<ClaudeSdkOneShotResult> => {
    const cwd = realpathSync(grant?.cwd ?? HEADLESS_CWD);
    const executable = form?.executable ?? await deps.executable();
    if (controller.signal.aborted) {
      throw cancelError ?? new Error("Claude Agent SDK run aborted");
    }

    // `tools: []` disables every BUILT-IN tool, and nothing more. The prompt embeds
    // child-session transcripts and repo content from a diff, the model only ever needs to
    // emit JSON, and a crafted transcript must not be able to steer it into invoking tools.
    // `tools: []` alone does not deliver that: MCP tools, the operator's claude.ai account
    // connectors among them, are not in that list and survived it. What keeps them out is
    // `claudeOneShotSettings`, `strictMcpConfig` and the `CLAUDE_AI_CONNECTORS_ENV` switch
    // below; read `claudeOneShotSettings`'s comment before touching any of them.
    //
    // ONE tool survives that filter, and only when `outputFormat` is set below: the CLI
    // appends `StructuredOutput` AFTER applying the tool list, so "every tool disabled" is
    // not literally true on the schema path. The safety claim above still holds, because of
    // what that one tool is - read-only, not open-world, permission-free, and it does
    // nothing but hand back the model's own answer. There is no capability there for a
    // crafted transcript to steer into.
    //
    // A validated grant widens that for a caller that has argued for it. Today only the
    // Inspector does. Its deny rules travel as inline flag settings, which the SDK defines
    // as the same highest-priority layer as CLI `--settings`; `settingSources: []` disables
    // filesystem settings without disabling this payload. The subprocess-boundary test
    // pins that composition so an SDK change cannot silently detach the rules.
    //
    // Every initial query starts with an empty context. The sole continuation is
    // an oversized citation correction scoped to the frozen review's prior turn.
    //
    // It matters because these reviewers inspect MANY unrelated sessions and submissions.
    // Anything that let one invocation see another's context would grow context across
    // them and let one review influence the next. Every review starts its own session.
    //
    // `persistSession: false` is deliberately NOT passed. It would stop these runs writing
    // a transcript at all, which sounds tidy but deletes the only record of what a
    // headless run did. For this fixed cwd, `goal/prune.ts` already bounds them by age on
    // purpose; that is the considered answer, and disabling persistence would quietly make
    // it dead code. A granted Inspector run uses its worktree as cwd and therefore writes
    // outside that sweep. This is the existing override-cwd pruner gap documented beside
    // the print transport in `claude-cli.ts`; the SDK path inherits it rather than widening
    // transcript cleanup in a security-sensitive transport change.
    //
    // `realpathSync` is load-bearing on macOS, where TMPDIR is commonly a symlink. Claude
    // records the resolved cwd in its encoded project path, and `headlessTranscriptDir()`
    // resolves the same value before sweeping. Passing the unresolved spelling would make
    // the test seam and the pruner disagree about where this run belongs.
    subprocessEnv = form?.env ?? deps.env(cwd);
    liveRun.assertCanStart();
    const query = await deps.query({
      assertCanStart: () => liveRun.assertCanStart(),
      prompt: images.length === 0
        ? prompt
        : oneUserMessage(claudeImageUserMessage(prompt, images)),
      options: {
        ...(opts.reviewConversation?.resume ? { resume: opts.reviewConversation.resume } : {}),
        tools: grant ? [...grant.tools] : [],
        settings: form || isolated ? PRIVATE_CLAUDE_SETTINGS : claudeOneShotSettings(grant),
        ...(form || isolated ? { persistSession: false as const, extraArgs: { "disable-slash-commands": null, "no-chrome": null } } : {}),
        settingSources: [],
        // No `mcpServers`, on purpose: strict mode with none admits no MCP server at all.
        strictMcpConfig: true,
        // What each of the three shapes of run here costs in turns. The claim that used to
        // stand here - that a tool-less one-shot "can and should finish in one turn" - was
        // true only of the third, and applying it to the second shipped a P0: 4 of 6 small
        // prompts and 1 of 1 at a realistic 198 KB died `error_max_turns`, and 6 of 8 live
        // workflow context compactions silently degraded to `status:"fallback"`.
        //
        // A GRANT gets no cap at all. An Inspector review's first assistant turn commonly
        // asks Read/Grep/Glob, and the tool result has to reach a later assistant turn
        // before a verdict exists; there is no honest number to guess, and its wall-clock
        // timeout is the real bound. Note the Inspector sends a grant AND a schema, so this
        // branch also covers everything below.
        //
        // A SCHEMA costs THREE, and the budget is measured rather than guessed.
        // `outputFormat: { type: "json_schema" }` below is settled only by a
        // `StructuredOutput` call, and disassembling the CLI this actually runs gives three.
        // Which binary that is matters: `sdk-deps.ts` pins the OPERATOR's installed `claude`
        // (2.1.228 when this was measured), never the CLI bundled inside
        // `@anthropic-ai/claude-agent-sdk`, whose own code here only serializes flags - so
        // reading the npm package to predict this behaviour answers about the wrong build.
        //   1. the model answers in prose, because nothing forces the tool up front;
        //   2. `[structured-output-enforce]` is injected, AT MOST ONCE per real user turn -
        //      an explicit already-enforced sentinel means there is no enforcement loop to
        //      leave room for;
        //   3. one Ajv revalidation, because an ERRORED `StructuredOutput` result does not
        //      end the turn. Live here rather than theoretical: every schema
        //      `providerJsonSchema` renders falls back to NON-strict on `minLength` /
        //      `minimum` / `maximum` / `default` (8 such fields in `QueueVerdictSchema`, 4
        //      in `TriageReportSchema`, 2 in `BacklogReportSchema`), so the provider is left
        //      unconstrained while the tool still Ajv-validates the whole schema.
        // `maxTurns: 2` measured 6/6 and 2/2 only because it never reached step 3.
        //
        // Direct persona reviews also get three turns: large tool-less reviews have
        // reached the single-turn limit before returning their verdict (#1966).
        // Other plain text calls get one turn, and that is the shape the old claim was actually true
        // of: with no grant there is no tool result to wait for, and with no schema there is
        // no enforcement or revalidation to pay for.
        //
        // Explicit rather than omitted, on purpose. The SDK does bound this path itself
        // (`error_max_structured_output_retries` / `structured_output_retry_exhausted`,
        // sdk.d.ts:4271 and :6909), but every number above is an undocumented vendor
        // internal on a surface that has already moved, and this block exists to say which
        // bounds are OURS. Inheriting theirs silently would make the next move invisible
        // from here.
        ...(grant ? {} : { maxTurns: opts.schema || opts.role === "workflow:persona" ? 3 : 1 }),
        cwd,
        ...(grant?.additionalDirs?.length
          ? { additionalDirectories: grant.additionalDirs.map((dir) => realpathSync(dir)) }
          : {}),
        pathToClaudeCodeExecutable: executable,
        // A headless Claude run fires the same machine-installed hooks as an interactive
        // one. Strip every inherited pane identity and add the independent marker that
        // lets a current hook decline the event entirely. Both layers matter because the
        // installed hook may come from an older checkout.
        //
        // claude.ai connectors are off for the same reason built-in tools are, and also
        // because their schemas alone can exceed a small model's context (see
        // `CLAUDE_AI_CONNECTORS_ENV`). A grant holds only built-in tools, so no run here needs
        // a connector.
        env: {
          ...subprocessEnv,
          MISSION_HEADLESS: "1",
          [CLAUDE_AI_CONNECTORS_ENV]: "false",
          ...(isolated ? {
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
            ENABLE_TOOL_SEARCH: "false",
          } : {}),
        },
        abortController: controller,
        stderr: (data) => {
          stderr = (stderr + data).slice(-4_096);
        },
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
        ...(opts.thinking === "off" ? { thinking: { type: "disabled" as const } } : {}),
        // A string replaces Claude Code's own system prompt for this one-shot.
        ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
        ...(opts.maxBudgetUsd !== undefined ? { maxBudgetUsd: opts.maxBudgetUsd } : {}),
        ...(opts.schema
          ? { outputFormat: { type: "json_schema" as const, schema: opts.schema } }
          : {}),
      },
    });

    let cliVersion: string | undefined;
    let rateLimitAt: number | undefined;
    for await (const frame of query) {
      if (form) rateLimitAt = claudeFormRateLimit(frame) ?? rateLimitAt;
      cliVersion ??= claudeInitVersion(frame);
      if (frame.type !== "result") continue;
      if (frame.subtype !== "success" || frame.is_error === true) {
        throw form || isolated ? privateClaudeFailure(frame, rateLimitAt) : resultFailure(frame);
      }
      const text = resultText(frame, opts.schema !== undefined);
      if (form && Buffer.byteLength(text) > FORM_RUN_REPLY_LIMIT) throw new Error("Form subscription reply exceeds the limit");
      return {
        text,
        envelope: frame,
        cliVersion,
      };
    }
    throw new Error("Claude Agent SDK stream ended without a result");
  };

  try {
    return await Promise.race([execute(), cancelled]);
  } catch (error) {
    if (cancelError) throw cancelError;
    if (error instanceof LiveRunDraining) throw error;
    if (form || isolated) throw error instanceof ProviderFailure ? error : privateFormFailure(stderr);
    throw diagnostic(error, stderr);
  } finally {
    timer.clear();
    opts.signal?.removeEventListener("abort", onAbort);
    live.delete(run);
    if (form) controller.abort();
    cleanupAgentSubprocessEnv(subprocessEnv);
  }
}
