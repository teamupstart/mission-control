// The third axis: which MODEL does the app's own offline work.
//
// Foreman's review/verify/triage/backlog calls, the goal refiner, the task titler, the
// away digest and the Inspector all shell out to a model that is NOT the agent in the
// card. That is a provider choice, independent of the harness being watched - which is
// why this file is nowhere near `Harness`. Folding the two together would mean you could
// not review a Pi session with Claude, or run titling on a cheaper local model.
//
// Pure, and in `shared`, for the reason `cost.ts`, `backlog.ts` and `foreman-models.ts`
// are: the daemon SPAWNS with these answers and the settings panel DISPLAYS them, and a
// panel that describes a runner the daemon does not actually use is a confident wrong
// answer to "what is this running as?". No `node:` imports, no `process.env` reads - the
// web bundle imports this.
//
// WHICH MODEL a given call runs as is deliberately NOT decided here.
// `@shared/model-choice.ts` owns that ladder (config key -> env var -> shipped fallback,
// reporting which of the three won) and the ROLES stay with their subsystem:
// `@shared/foreman-models.ts` holds Foreman's four, `@shared/inspector.ts` its one, and
// `@shared/llm-jobs.ts` the daemon's own background jobs. A runner answers "how is a model
// called"; a role answers "which model". Two questions, and only the first one is this
// file's.

import type { LlmSpendContext, LlmSpendModelUsage, LlmSpendPrice, LlmSpendRole } from "./llm-spend.ts";
import type { ModelSource } from "./model-choice.ts";
import type { ThinkingLevel } from "./types.ts";
import { harnessAvailable, launchEffortLevels } from "./harness-capabilities.ts";
import { RASTER_IMAGE_MIME_TYPES, type RasterImageMimeType } from "./images.ts";

/**
 * Every provider that can do the app's offline work.
 *
 * A `Record<LlmRunnerId, LlmRunner>` (see `src/server/llm/index.ts`) is what makes a new
 * id fail typecheck until it is actually implemented, the same trick
 * `SESSION_FIELD_COMPARATORS` plays on a new `Session` field. Adding an id here and
 * nothing else must not compile.
 */
export const LLM_RUNNER_IDS = ["claude", "codex", "gemini"] as const;

/** Intake ceiling before parsing model reply elements, separate from output trimming. */
export const LLM_REPLY_COLLECTION_MAX = 1_000;

export type LlmRunnerId = (typeof LLM_RUNNER_IDS)[number];

/**
 * The runner used when nothing says otherwise.
 *
 * `claude` because that is what every offline call is today, and because the CLI is
 * already installed and authenticated on any machine running this app - the operator does
 * not have to hold an API key for the app's own bookkeeping.
 *
 * In `shared` rather than beside `LLM_RUNNERS` because the RESOLVER below is shared: the
 * daemon reads the config from the DB, the Foreman worker reads it off a route, and the
 * settings panel renders what both of them will do. Three readers, one fallback.
 */
export const DEFAULT_LLM_RUNNER_ID: LlmRunnerId = "claude";

/**
 * The `envVar()` suffix naming the runner, so an operator can pin one without the
 * dashboard - the same escape hatch every model id already has.
 *
 * Split from the printed spelling below for the reason `INSPECTOR_MODEL_ENV` is: the
 * daemon looks it up through the `MISSION_` / `FLEET_` / `HARNESS_` chain while the panel
 * prints one name a human can actually export, and two literals would let the printed one
 * drift off the one that works.
 */
export const LLM_RUNNER_ENV = "LLM_RUNNER";

/** The env var as the operator would type it. Shown in the settings panel. */
export const LLM_RUNNER_ENV_VAR = `MISSION_${LLM_RUNNER_ENV}`;

/** The two wire protocols Claude Code can use for one headless call. */
export const CLAUDE_TRANSPORTS = ["print", "sdk"] as const;

export type ClaudeTransport = (typeof CLAUDE_TRANSPORTS)[number];

/** The wire protocol used when neither config nor the environment pins one. */
export const DEFAULT_CLAUDE_TRANSPORT: ClaudeTransport = "sdk";

/**
 * The `envVar()` suffix selecting Claude's headless transport.
 *
 * Kept beside `LLM_RUNNER_ENV` for the same reason: the daemon reads the suffix through
 * the `MISSION_` / `FLEET_` / `HARNESS_` chain, while documentation prints the one
 * `MISSION_` spelling an operator should export.
 */
export const CLAUDE_TRANSPORT_ENV = "CLAUDE_TRANSPORT";

/** The env var as the operator would type it. */
export const CLAUDE_TRANSPORT_ENV_VAR = `MISSION_${CLAUDE_TRANSPORT_ENV}`;

export function isClaudeTransport(value: string): value is ClaudeTransport {
  return (CLAUDE_TRANSPORTS as readonly string[]).includes(value);
}

/**
 * The two ways one headless Codex call can be made.
 *
 * `exec` spawns `codex exec` and reads its `--json` event stream, which is what this runner
 * has always done. `sdk` drives the same binary through `@openai/codex-sdk`, whose typed
 * thread API replaces the hand-rolled event decoding.
 *
 * WHAT THIS IS NOT is worth stating plainly, because the reverse was assumed once and the
 * measurement says otherwise: it is NOT a direct API client and it is NOT faster. The SDK
 * spawns the same executable, so the two transports differ in how the reply is PARSED, not
 * in how it is fetched. Measured on this machine, a `gpt-5.6-luna` title call takes 4.5-7.7s
 * wall, of which only ~0.3-0.6s is the process and none of it scales with prompt size -
 * 72,422 input tokens answered in the same time as 12,414. The remainder is the model round
 * trip and no transport can remove it.
 *
 * `exec` therefore remains the default. Choosing `sdk` buys typed events and a supported
 * resume path, and costs a dependency; it does not buy latency.
 */
export const CODEX_TRANSPORTS = ["exec", "sdk"] as const;

export type CodexTransport = (typeof CODEX_TRANSPORTS)[number];

/**
 * The transport used when neither config nor the environment pins one.
 *
 * `exec`, deliberately - the shipped path stays the one with years of behaviour behind it,
 * and an operator opts into the SDK rather than being migrated by an upgrade.
 */
export const DEFAULT_CODEX_TRANSPORT: CodexTransport = "exec";

/** The `envVar()` suffix selecting Codex's headless transport. See `CLAUDE_TRANSPORT_ENV`. */
export const CODEX_TRANSPORT_ENV = "CODEX_TRANSPORT";

/** The env var as the operator would type it. */
export const CODEX_TRANSPORT_ENV_VAR = `MISSION_${CODEX_TRANSPORT_ENV}`;

export function isCodexTransport(value: string): value is CodexTransport {
  return (CODEX_TRANSPORTS as readonly string[]).includes(value);
}

/**
 * The two ways one headless Gemini call can be made.
 *
 * `headless` runs the operator's own Antigravity CLI (`agy`) for one prompt: a one-shot
 * `agy acp --disable-telemetry` session in a private `--gemini-dir`, so the call reuses the
 * Google login agy already holds and needs nothing else configured. The id predates agy (it
 * once meant `gemini -p`) and is kept because transport ids are persisted and append-only.
 * `sdk` calls the Gen AI API in-process through `@google/genai`, which needs `GEMINI_API_KEY`
 * (or Vertex AI environment) in the daemon's environment and buys a provider-enforced JSON
 * Schema, native image parts and an abort that needs no process kill.
 *
 * Unlike Codex's `sdk`, the two transports here do NOT run the same thing: one is agy's agent
 * loop with every tool call it asks about refused, the other a bare model request. That is why the runner
 * reports a structured-output guarantee for `sdk` only.
 */
export const GEMINI_TRANSPORTS = ["headless", "sdk"] as const;

export type GeminiTransport = (typeof GEMINI_TRANSPORTS)[number];

/**
 * The transport used when neither config nor the environment pins one.
 *
 * `headless`, because it is the one that works on any machine where `agy` is signed in;
 * `sdk` needs an API credential in the daemon's environment that most installs do not have.
 */
export const DEFAULT_GEMINI_TRANSPORT: GeminiTransport = "headless";

/** The `envVar()` suffix selecting Gemini's headless transport. See `CLAUDE_TRANSPORT_ENV`. */
export const GEMINI_TRANSPORT_ENV = "GEMINI_TRANSPORT";

/** The env var as the operator would type it. */
export const GEMINI_TRANSPORT_ENV_VAR = `MISSION_${GEMINI_TRANSPORT_ENV}`;

export function isGeminiTransport(value: string): value is GeminiTransport {
  return (GEMINI_TRANSPORTS as readonly string[]).includes(value);
}

/**
 * Whether a runner may be chosen for NEW offline work under the current flag state.
 *
 * Every runner id is also a harness id, and a runner is gated by exactly the preview flag
 * that gates its harness (`HarnessCapabilities.previewFlag`), so this reads that one slot
 * rather than keeping a second list of which runners are in preview.
 */
export function llmRunnerAvailable(runner: LlmRunnerId, geminiEnabled: boolean): boolean {
  return harnessAvailable(runner, geminiEnabled);
}

/** Runners offered for a fresh choice, hiding a preview runner while its flag is off. */
export function visibleLlmRunners(geminiEnabled: boolean): LlmRunnerId[] {
  return LLM_RUNNER_IDS.filter((runner) => llmRunnerAvailable(runner, geminiEnabled));
}

/**
 * Runners a provider `<select>` lists when it may already hold a saved choice.
 *
 * Keeps `current` in declaration order even while its flag is off. A select whose stored
 * value is missing from its options paints another option as chosen, and the next unrelated
 * edit would write that over the operator's saved Gemini choice - see "Nameable is wider than
 * addable" in the change contracts.
 */
export function pickableLlmRunners(geminiEnabled: boolean, current?: string | null): LlmRunnerId[] {
  return LLM_RUNNER_IDS.filter((runner) => llmRunnerAvailable(runner, geminiEnabled) || runner === current);
}

/**
 * The provider rows a picker lists: `pickableLlmRunners` applied to the labelled rows the
 * daemon sends. Generic over the row so a caller keeps whatever else it carries.
 */
export function pickableLlmProviders<T extends { id: LlmRunnerId }>(
  providers: readonly T[],
  geminiEnabled: boolean,
  current?: string | null,
): T[] {
  const pickable = pickableLlmRunners(geminiEnabled, current);
  return providers.filter((provider) => pickable.includes(provider.id));
}

/**
 * Why a stored provider is not the one running, for the note under the control that holds it.
 * An id this build has never heard of and a known provider whose preview flag is off are both
 * reported through `unknown`, but telling the operator the second "is not a provider this build
 * has" would send them looking for an upgrade rather than at the Feature flags tab.
 */
export function unreadableLlmProviderReason(id: string): string {
  return isLlmRunnerId(id)
    ? `"${id}" is turned off by its preview feature flag`
    : `"${id}" is not a provider this build has`;
}

/**
 * Whether a runner may run NEW work right now. Every resolver below takes one, so a stored
 * choice of a runner whose preview flag is off is treated like a stored id this build cannot
 * read: kept in the config, reported through `unknown`, and replaced by the next rung down.
 * Turning the flag back on restores it with no write.
 *
 * Every resolver REQUIRES one - there is no default - so a new ladder that forgets the gate
 * fails to compile rather than silently running a disabled provider. The daemon passes
 * `liveLlmRunnerAvailable`; `EVERY_LLM_RUNNER` is for callers that genuinely have no flag state
 * (tests, and schema-only checks), and must be passed on purpose.
 */
export type LlmRunnerAvailability = (runner: LlmRunnerId) => boolean;

export const EVERY_LLM_RUNNER: LlmRunnerAvailability = () => true;

/**
 * The one gate every ladder applies to a stored provider id: is it a provider this build has,
 * AND may it run new work right now. Anything else - an unreadable id, or a preview provider
 * whose flag is off - is treated identically by every caller.
 */
export function llmRunnerHonoured(asked: string, available: LlmRunnerAvailability): asked is LlmRunnerId {
  return isLlmRunnerId(asked) && available(asked);
}

/**
 * One rung of a provider ladder: the stored id when the gate honours it, otherwise the rung
 * below (`inherit`) with the dropped id reported in `unknown`. Shared so the "keep it, report
 * it, fall through" rule is written once rather than per ladder.
 */
export function honourStoredLlmRunner(
  asked: string,
  source: ModelSource,
  available: LlmRunnerAvailability,
  inherit: () => ResolvedLlmRunner,
): ResolvedLlmRunner {
  if (llmRunnerHonoured(asked, available)) return { id: asked, source, unknown: null };
  return { ...inherit(), unknown: asked };
}

/** A runner id, and which of the three layers chose it. */
export interface ResolvedLlmRunner {
  id: LlmRunnerId;
  source: ModelSource;
  /**
   * The value that was asked for and could not be honoured, or null when nothing was
   * dropped.
   *
   * Reported rather than swallowed: a config naming a runner this build does not have is
   * indistinguishable from an unset one once it has been silently replaced, and the
   * operator would read the panel's "Claude Code" as their own choice rather than as a
   * fallback from the id they typed.
   */
  unknown: string | null;
}

/**
 * Rank the three layers for the RUNNER, the same order `resolveModelChoice` ranks a model
 * id: config, then env, then the shipped default.
 *
 * Separate from `resolveModelChoice` because the two validate differently and must. A
 * model id is free text - the `claude` CLI accepts ids this repo has no business knowing
 * about - while a runner id has to name something in `LLM_RUNNERS` or there is nothing to
 * spawn. An unrecognised one therefore falls back rather than being handed on, which
 * matters in exactly one direction: the config is PERSISTED, so a downgrade (or a runner
 * withdrawn) leaves a stored id this build cannot resolve, and the app has to keep working
 * rather than fail to do its own bookkeeping.
 */
export function resolveLlmRunner(
  configValue: string | null | undefined,
  envValue: string | null | undefined,
  available: LlmRunnerAvailability,
): ResolvedLlmRunner {
  for (const [value, source] of [
    [configValue, "config"],
    [envValue, "env"],
  ] as const) {
    const asked = value?.trim();
    if (!asked) continue;
    return honourStoredLlmRunner(asked, source, available, () =>
      ({ id: DEFAULT_LLM_RUNNER_ID, source: "default", unknown: null }));
  }
  return { id: DEFAULT_LLM_RUNNER_ID, source: "default", unknown: null };
}

/** Whether a string names a runner this build actually has. */
export function isLlmRunnerId(value: string): value is LlmRunnerId {
  return (LLM_RUNNER_IDS as readonly string[]).includes(value);
}

/**
 * A grant of tools to one run, and the two things that have to come with it.
 *
 * These three travel together because they are one decision, not three options. Handing a
 * model tools is what makes an untrusted prompt dangerous; `cwd` is what bounds what those
 * tools can reach, and `denyPaths` is what carves the credential stores back out. A shape
 * that let a caller pass `tools` without the other two would be an interface that makes
 * the unsafe call the easy one.
 *
 * The absence of a grant is the default and the common case: every caller but the
 * Inspector embeds untrusted transcript or repo text in its prompt and needs the model to
 * do nothing but emit JSON. See `LlmRunner.run`.
 */
export interface LlmToolGrant {
  /**
   * Tool names the run may use. Must be non-empty (an empty grant is `null`, not `[]`) and
   * every name must appear in the runner's `sandbox.tools`, or the run is refused.
   */
  tools: readonly string[];
  /**
   * Absolute working directory the run is scoped to.
   *
   * Required, and absolute: under a one-shot run there is nobody to approve a read outside
   * the directory, so the directory IS the read scope. A relative path would resolve
   * against whatever process happened to spawn the run, which is not a scope anyone chose.
   */
  cwd: string;
  /**
   * Further absolute directories the granted tools may read, for a review whose work spans
   * more than one repository. Absent means `cwd` alone.
   */
  additionalDirs?: readonly string[];
  /**
   * Path globs no granted tool may read, enforced by the provider rather than by asking
   * the model nicely.
   *
   * Provider-NEUTRAL on purpose: these are globs, not one provider's permission syntax, so
   * a runner that expresses denials differently can still honour them (and one that cannot
   * express them at all declares `sandbox: null` and is never handed a grant).
   */
  denyPaths: readonly string[];
}

/**
 * One immutable local image attached to a fresh headless model call.
 *
 * This is an internal runner contract, not a browser wire shape. The daemon owns the
 * absolute path and records the other fields when it freezes the bytes. A runner verifies
 * every field against the open file before it starts a provider process.
 */
export interface LlmImageInput {
  /** Stable evidence identity used in bounded diagnostics and later audit records. */
  readonly id: string;
  /** Absolute daemon-owned path on the provider process's host. */
  readonly path: string;
  /** MIME type already established by sniffing the immutable bytes. */
  readonly mimeType: RasterImageMimeType;
  /** Raw file bytes, before Claude's base64 transport expansion. */
  readonly bytes: number;
  /** Lowercase hexadecimal SHA-256 of the exact file bytes. */
  readonly sha256: string;
}

/**
 * Conservative limits shared by every headless provider and by the next intake phase.
 *
 * The installed Codex CLI accepts repeated `exec --image` inputs. Claude accepts the same
 * four raster MIME types, with base64 image blocks capped below its request envelope. Five
 * MiB raw expands to at most 6,990,508 base64 bytes, and 20 MiB raw expands to about
 * 28 MB including per-image padding, leaving room inside Claude's 32 MB request limit for the prompt
 * and JSON framing. The item count accommodates small, separate proofs while the aggregate
 * byte limit keeps the transport envelope bounded.
 */
export const LLM_IMAGE_LIMITS = {
  maxCount: 48,
  maxBytesPerImage: 5 * 1024 * 1024,
  maxAggregateBytes: 20 * 1024 * 1024,
  maxIdChars: 128,
  base64ExpansionNumerator: 4,
  base64ExpansionDenominator: 3,
  allowAnimatedGif: false,
  mimeTypes: RASTER_IMAGE_MIME_TYPES,
} as const;

/** Exact encoded byte count for standard padded base64. */
export function base64EncodedBytes(rawBytes: number): number {
  return 4 * Math.ceil(rawBytes / 3);
}

/** Prompt bytes plus raw attached image bytes, for provider-neutral call accounting. */
export function llmRunInputBytes(
  prompt: string,
  images: readonly Pick<LlmImageInput, "bytes">[] = [],
): number {
  return images.reduce(
    (total, image) => total + image.bytes,
    new TextEncoder().encode(prompt).byteLength,
  );
}

export interface ResolvedLlmEffort {
  /** Null leaves the provider's own default in effect. */
  level: ThinkingLevel | null;
  /** A saved override that the selected provider and model do not offer. */
  unsupported: ThinkingLevel | null;
}

export function resolveLlmEffort(
  runner: LlmRunnerId,
  model: string | null,
  effort: ThinkingLevel | null | undefined,
): ResolvedLlmEffort {
  if (!effort) return { level: null, unsupported: null };
  return launchEffortLevels(runner, model).includes(effort)
    ? { level: effort, unsupported: null }
    : { level: null, unsupported: effort };
}

export interface LlmRunOptions {
  /** Only a frozen Persona review may continue its first turn for a citation correction.
   * Capture the provider's session metadata on a fresh call, or resume that specific ID. */
  reviewConversation?:
    | { capture: (id: string, openingUsage?: LlmSpendModelUsage[]) => void; resume?: never }
    | { resume: string; openingUsage?: LlmSpendModelUsage[]; capture?: never };
  /** Cancel this call, including any running provider process. */
  signal?: AbortSignal;
  /**
   * The model id. Omit to inherit whatever the provider defaults to, which is both the
   * priciest and the least predictable choice - every cheap caller should name one.
   */
  model?: string;
  /**
   * The reasoning effort for this call. Omit for the provider's own default, which is every
   * caller's historical behavior. A caller must pass only a level the provider offers for
   * `model` (`launchEffortLevels`); the runner forwards it as the provider's launch flag
   * rather than checking it again.
   */
  effort?: ThinkingLevel;
  /**
   * `off` asks the provider to answer without a reasoning pass: Claude's thinking disabled,
   * Codex's reasoning effort `none`. Omit for the provider's default. For a short classification
   * whose budget is a few seconds, the thinking is most of the delay (voice routing, Phase 4).
   */
  thinking?: "off";
  /**
   * A system prompt that REPLACES the provider's own default one, for a call that needs no agent
   * framing. A runner whose provider has no system prompt slot puts it ahead of the prompt. Gemini's
   * `headless` transport (agy) offers only a slot that appends to agy's own instructions, so there
   * it is appended, not a replacement. Omit for the provider's default, which is every other
   * caller's behaviour.
   */
  systemPrompt?: string;
  /** Wall-clock budget for the whole call. Omit to take the runner's own default. */
  timeoutMs?: number;
  /**
   * Optional provider-enforced spend ceiling for this call.
   *
   * Omit when the caller owns no dollar policy. A transport that can enforce the ceiling
   * passes it through; one that cannot must not invent a different limit.
   */
  maxBudgetUsd?: number;
  /**
   * Tools for this run, or `null`/omitted for the default: NOTHING enabled.
   *
   * The default lives here, inside the interface, and not at the call sites. That is the
   * point: it is what makes it safe to put a stranger's transcript in a prompt, and
   * widening it for the one caller that argued for it must not widen it for the rest.
   */
  grant?: LlmToolGrant | null;
  /**
   * Ordered native image inputs for this fresh call. Omit for the exact historical
   * text-only provider shape. An empty list is treated identically to omission.
   */
  images?: readonly LlmImageInput[];
  /**
   * A JSON Schema the provider validates the reply against, when it can.
   *
   * This guarantees the reply's input shape only. Callers must still run their own Zod
   * parse because transforms, preprocessing and cross-field refinements are not JSON
   * Schema constraints. A runner without structured-output support states the schema in
   * the prompt instead (Gemini's headless ACP transport has no schema slot): losing the
   * guarantee costs a retry, unlike silently weakening a tool grant.
   */
  schema?: Record<string, unknown>;
  /**
   * Who is spending, when the spender is not a card. Omit for a run nobody is accounting
   * for yet.
   *
   * Set it and the runner reports the run's own usage under that key the moment it
   * finishes - see `src/server/llm/spend.ts`. It is an option on the RUN rather than an
   * argument to a reporting call the caller makes afterwards, because two of the six
   * headless call sites bypass `runStructured` entirely and would have been missed by a
   * hook anywhere above this interface. Here there is exactly one place a run can start
   * from, so "we forgot to account for that one" stops being reachable.
   */
  role?: LlmSpendRole;
  /**
   * What the run is for: its task, pull request, workflow and judge. Recorded beside the
   * spend and ignored without a `role`. The runner adds `effort` itself.
   */
  spendContext?: LlmSpendContext;
  /**
   * Require a strictly isolated, fresh, tool-free, connector-free, non-persistent call with
   * content-free failure diagnostics (`focused-inbox` Phase 5). Refused if `grant`,
   * `reviewConversation`, or `images` are supplied, or if the runner's active transport
   * cannot prove isolation (`isolatedCallSupported !== true`).
   */
  isolated?: boolean;
}

/**
 * What a runner will accept in a grant, or `null` when it cannot sandbox one at all.
 *
 * `null` is a real answer, not a stub: a runner that cannot bound a tool grant must REFUSE
 * one rather than quietly drop it, because "the provider ignored the deny list" and "the
 * provider honoured it" look identical from the call site until something leaks.
 */
export interface LlmSandboxSpec {
  /**
   * The complete set of tool names a grant may name. Read-only tools only, by
   * construction - a caller cannot reach for a mutating tool without editing the runner,
   * which is where the argument for it belongs.
   */
  tools: readonly string[];
  /**
   * True when `denyPaths` are enforced by the provider itself. False would mean the denial
   * is advisory (a line in the prompt), which is not a sandbox and should be read as one.
   */
  enforcesDenyPaths: boolean;
}

/**
 * Where a runner's finished runs leave files behind, or `null` when they leave nothing.
 *
 * Not a detail: `claude -p` writes a full transcript per run, nothing reads them, and
 * nothing deleted them until `goal/prune.ts` existed - 153 of 250 transcripts sampled on
 * one machine were the app's own. A provider that litters has to say so here, or the
 * sweeper has no way to learn about it short of someone noticing a full disk.
 */
export interface LlmLitterSpec {
  /**
   * Absolute directory (or directories) the runs pile up in. A function: it can depend on
   * TMPDIR. A list is for a provider that can file the same runs in more than one place over
   * time (Gemini CLI moved from hashed project directories to named ones).
   */
  dir(): string | readonly string[];
  /**
   * Filename suffix (or suffixes) the sweep may delete. Never `"*"`: the directory is not
   * necessarily exclusively ours, and a sweep that deletes whatever it finds is a bug waiting
   * for a shared parent directory. A list is for a provider whose versions name the same
   * file differently (Gemini CLI's `.json` and `.jsonl` chat files).
   */
  ext: string | readonly string[];
}

/** A runner capability that makes a provider-side JSON Schema promise meaningful. */
export interface LlmStructuredOutputSpec {
  /** Literal so a future weaker mode cannot be mistaken for provider validation. */
  guaranteesInputShape: true;
}

/**
 * One provider of offline model calls.
 *
 * ## The contract, which is not just the signature
 *
 * **Every initial call starts from an empty context.** This is the load-bearing property, and it
 * is a correctness one rather than a nicety. The Foreman reviews MANY sessions: an
 * implementation that carried context between calls would grow that context monotonically
 * across every session it ever looked at, and would let session A's transcript decide the
 * verdict on session B.
 *
 * A frozen Persona correction can explicitly resume its own first turn by ID.
 * Other callers start fresh, regardless of which provider handled the last run. The
 * tempting way to lose it is a warm held-open process to skip the spawn: verified, a
 * held-open `--input-format stream-json` process does exactly the wrong thing (turn 2
 * answers questions about turn 1), and measured, the saving is only ~1.8-2.4s of a 4-6s
 * call because the prompt cache is server-side and survives process death. Almost nothing
 * to buy, a correctness property to lose.
 *
 * **A run must not be attributable to a human's session.** A headless run of an agent CLI
 * is that agent, so it fires the same instrumentation a person's session does. An
 * implementation must strip the spawner's terminal identity from the child's environment
 * and mark the run as ours, or its events bind to whichever card the daemon was launched
 * from. That is not hypothetical - it had fused two different real cards onto one headless
 * run's uuid before `headlessEnv()` existed. Test: `claude-cli-headless-env.test.ts`.
 */
/** Prepared, subscription-only, tool-free turn transport. Context is supplied by the form owner. */
export interface LlmFormConversation {
  credential: string;
  run(prompt: string, options: {
    model: string;
    systemPrompt: string;
    schema: Record<string, unknown>;
    signal: AbortSignal;
    timeoutMs: number;
  }): Promise<{ text: string; model: string }>;
}

export interface LlmRunner {
  id: LlmRunnerId;
  /** Human-facing name, for the settings panel. */
  label: string;

  /**
   * One prompt in, the model's text out. Starts fresh unless a frozen Persona
   * correction explicitly supplies its own first turn's provider conversation.
   *
   * The return value is the model's text with any provider envelope already removed
   * (`claude -p --output-format json` wraps it in `{ result: "…" }`). The envelope belongs
   * to the runner because a different provider has a different one, and a caller that
   * unwraps is undoing what its runner asked for.
   *
   * Rejects on spawn failure, timeout, a non-zero exit, or a grant this runner cannot
   * honour. Never resolves with a partial answer.
   */
  run(prompt: string, opts?: LlmRunOptions): Promise<string>;

  /**
   * Bind a correction call's accounting to the transport's launch boundary. A runner
   * with local resume prerequisites calls start after validating them and immediately
   * before sending the turn. If start throws, the transport must not launch.
   */
  withReviewResumeStart?(start: () => void): LlmRunner["run"];

  /** No-utterance account probe. Only qualified transports expose a prepared form call. */
  prepareFormConversation?(signal: AbortSignal): Promise<LlmFormConversation | "signed-out" | null>;

  /**
   * Optional: continue ONE conversation, keyed by `threadKey`.
   *
   * `null` when unsupported, which is the current answer for every runner here. If it is
   * ever implemented the key must be a SUPERVISED SESSION, never a process-wide or
   * app-wide thread - one conversation per observed session, never one shared across them,
   * or it reintroduces exactly the cross-session bleed `run` exists to prevent. For
   * `claude -p` the shape is `--session-id <uuid>` then `--resume`.
   */
  runInThread: ((threadKey: string, prompt: string, opts?: LlmRunOptions) => Promise<string>) | null;

  /**
   * Value one model's usage from a finished headless run, or `null` when this runner
   * cannot.
   *
   * Required rather than optional, and on the runner rather than in the ledger, because
   * "what did that cost" has a different answer per provider and only the provider's
   * adapter knows it: `claude -p` returns a figure it calculated itself, while a Codex run
   * returns tokens that Mission Control has to value against its own price snapshot. A
   * ledger that branched on the runner id would be the concrete-agent branch this codebase
   * exists to avoid; a `Record<LlmRunnerId, LlmRunner>` with this method on it means the
   * next provider cannot ship without stating its answer, including "I don't know".
   *
   * `null` is that honest answer and is not a failure - see `LlmSpendPrice`.
   */
  price(usage: LlmSpendModelUsage): LlmSpendPrice | null;

  /** Whether `LlmRunOptions.schema` is enforced by the provider. `null` means ignored. */
  structuredOutput: LlmStructuredOutputSpec | null;

  /**
   * Whether this runner's active transport can execute a strictly isolated call
   * (`LlmRunOptions.isolated`): no tools, no connectors/MCP, no hooks, no repo/filesystem
   * context, no local session/prompt persistence, and content-free failure diagnostics.
   * Absent or false fails closed.
   */
  readonly isolatedCallSupported?: boolean;

  /** What this runner will accept in `LlmRunOptions.grant`, or `null` if it accepts none. */
  sandbox: LlmSandboxSpec | null;

  /** What finished runs leave on disk for the sweeper, or `null` if they leave nothing. */
  litter: LlmLitterSpec | null;

  /**
   * Kill every run this runner started.
   *
   * Required, not optional, and every exit path should call it: these children are
   * deliberately detached (so a session poller cannot mistake one for a real session),
   * which also means they OUTLIVE their parent and keep burning tokens to nowhere.
   */
  killLiveRuns(): void;
}

/**
 * Check a grant against a runner before it reaches the provider. Returns the reason it is
 * refused, or `null` when it is fine.
 *
 * Shared rather than per-runner because every one of these failures is an interface
 * violation rather than a provider quirk, and because a runner that hand-rolled the checks
 * could quietly skip one. Refusing is the whole point - see `LlmSandboxSpec`.
 */
export function grantRefusal(
  sandbox: LlmSandboxSpec | null,
  grant: LlmToolGrant,
): string | null {
  if (!sandbox) return "this runner cannot sandbox a tool grant";
  if (grant.tools.length === 0) return "a grant with no tools: pass no grant instead";
  const unknown = grant.tools.filter((t) => !sandbox.tools.includes(t));
  if (unknown.length > 0) {
    return `tool(s) this runner will not grant: ${unknown.join(", ")}`;
  }
  // Not `path.isAbsolute` - this file may not import `node:path`. A leading slash is the
  // check that matters anyway: the failure being prevented is a path resolved against
  // whatever process spawned the run.
  if (!grant.cwd.startsWith("/")) return `grant cwd must be absolute, got ${grant.cwd || "(empty)"}`;
  const relative = grant.additionalDirs?.find((dir) => !dir.startsWith("/"));
  if (relative !== undefined) return `grant directories must be absolute, got ${relative || "(empty)"}`;
  return null;
}
