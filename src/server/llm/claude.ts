import { probeFormSubscription } from "./form-subscription.ts";
import { HEADLESS_CWD, killLiveClaudeRuns, runClaudePrint } from "../claude-cli.ts";
import { killLiveClaudeSdkRuns, runClaudeSdkOneShot } from "./claude-sdk.ts";
import {
  CLAUDE_SANDBOX,
  claudeGrantSettings,
} from "./claude-grant.ts";
import { parseReplyObject, unwrapEnvelope } from "./structured.ts";
import { finishReviewConversation, ReviewConversationIdSchema } from "./review-conversation.ts";
import { headlessTranscriptDir } from "../goal/prune.ts";
import { DEFAULT_CLAUDE_TRANSPORT, grantRefusal } from "@shared/llm.ts";
import { reportLlmSpend, spendReportIsRecordable } from "./spend.ts";
import { SpendReportSchema } from "@shared/protocol.ts";
import { cumulativeModelUsageDelta, cumulativeModelUsageReset } from "../sdk/cumulative-usage.ts";
import { claudeEnvelopeModels } from "../harness/claude/envelope.ts";
import type { ClaudeTransport, LlmRunOptions, LlmRunner } from "@shared/llm.ts";
import { reviewCorrectionSpendId, spendContextOf, type LlmSpendContext, type LlmSpendModelUsage, type LlmSpendReport, type LlmSpendRole } from "@shared/llm-spend.ts";
import type { ClaudeSdkOneShotDeps } from "../harness/claude/sdk-types.ts";

// Claude's `LlmRunner`: one provider identity with print and SDK wire transports.
//
// The print adapter remains in `claude-cli.ts`; the SDK one-shot is beside this module in
// `claude-sdk.ts`. Both keep their transport-specific arguments next to the code they
// constrain, while this module owns the invariant shared above them: grant validation,
// spend reporting, runner identity, litter, and shutdown coverage.
//
// The direction of the remaining import is the same story: `HEADLESS_CWD` and
// `headlessTranscriptDir()` stay where they are and are surfaced here, so the cwd a run
// spawns in and the directory its transcript lands in continue to come from ONE
// derivation. They disagree silently if they are ever computed twice - the sweep cleans an
// empty directory while the real one grows forever.

// Preserve the runner module's public contract while the pure grant policy lives outside
// either transport. Both print and SDK import the same renderer, so there is still exactly
// one derivation of Claude's permission payload and no circular transport dependency.
export { CLAUDE_GRANTABLE_TOOLS, claudeGrantSettings } from "./claude-grant.ts";

/**
 * The cwd a run without a grant spawns in.
 *
 * Exported from the runner because it is a CLAUDE property rather than a general one, and
 * the interface is right not to carry it: with no tools a working directory is meaningless
 * to the run itself, but Claude derives the directory it writes the run's transcript to
 * from the spawner's cwd, so this constant alone decides where they all pile up.
 */
export { HEADLESS_CWD };

/**
 * Turn either Claude transport's result envelope into a spend report.
 *
 * The envelope is READ rather than routed, and that is the whole design. Both transports
 * hand back everything the ledger wants - the run's own `session_id`, a cost figure Claude
 * calculated itself, and a per-model token breakdown - so accounting for a headless run
 * needs no exporter. Claude also exports OTel under its session ID. A review correction
 * uses the requested session for its ledger key and the returned session for OTel.
 *
 * The token reading itself lives in `claudeEnvelopeModels`, not here, because the Agent SDK
 * driver reads the SAME payload off its `result` frame - the CLI serializes one struct for
 * both transports. The headless runner adds the spend role and ledger identity.
 */
export function claudeSpendReport(
  reply: string | Record<string, unknown> | null,
  role: LlmSpendRole,
  requestedModel: string,
  ts: number,
  turn?: LlmRunOptions["reviewConversation"],
  cliVersion?: string,
  context?: LlmSpendContext,
): LlmSpendReport | null {
  const envelope = typeof reply === "string" ? parseReplyObject(reply) : reply;
  if (!envelope) return null;
  const sessionId = typeof envelope.session_id === "string" ? envelope.session_id : "";
  const resumeId = turn?.resume;
  const otelSessionId = resumeId ? ReviewConversationIdSchema.safeParse(sessionId).data : undefined;
  const models = turn?.resume
    ? claudeCorrectionModels(envelope, requestedModel, turn.resume === sessionId, turn.openingUsage, cliVersion)
    : claudeEnvelopeModels(envelope, requestedModel);
  if (models.length === 0) return null;
  const report: LlmSpendReport = {
    role, runner: "claude", ts, models,
    runId: resumeId ? reviewCorrectionSpendId(resumeId) : sessionId,
    ...(otelSessionId && { otelSessionId }),
    ...(context && { context }),
  };
  return spendReportIsRecordable(report) ? report : null;
}

function claudeCorrectionModels(
  envelope: Record<string, unknown>, requestedModel: string, matching: boolean,
  opening: LlmSpendModelUsage[] | undefined, cliVersion: string | undefined,
): LlmSpendModelUsage[] {
  const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(cliVersion ?? "");
  if (matching && version) {
    const [major, minor, patch] = version.slice(1).map(Number) as [number, number, number];
    // Before 2.1.277 headless resumes started cost and modelUsage at zero.
    if (major < 2 || (major === 2 && (minor < 1 || (minor === 1 && patch < 277))))
      return claudeEnvelopeModels(envelope, requestedModel);
  }
  if (!matching || !version || !opening?.length) {
    // Only flat per-turn tokens are attributable without a known cost baseline.
    return claudeEnvelopeModels({ usage: envelope.usage }, requestedModel);
  }
  const breakdown = claudeEnvelopeModels({ modelUsage: envelope.modelUsage }, requestedModel);
  if (breakdown.length) {
    const previous = new Map(opening.map(model => [model.modelId, model]));
    return breakdown.map(model => {
      const prior = previous.get(model.modelId);
      if (!prior || cumulativeModelUsageReset(model, prior)) return model;
      const delta = cumulativeModelUsageDelta(model, prior);
      if (prior.reportedCostUsd === null) delta.reportedCostUsd = null;
      return delta;
    });
  }
  // Without a model breakdown, usage counts this turn but total_cost_usd carries over.
  const flat = claudeEnvelopeModels({ usage: envelope.usage, total_cost_usd: envelope.total_cost_usd }, requestedModel);
  const model = flat[0];
  if (model && model.reportedCostUsd !== null) {
    const openingCost = opening.reduce<number | null>((sum, row) =>
      sum === null || row.reportedCostUsd === null ? null : sum + row.reportedCostUsd, 0);
    if (openingCost === null) model.reportedCostUsd = null;
    else if (model.reportedCostUsd >= openingCost) model.reportedCostUsd -= openingCost;
  }
  return flat;
}

function finishClaudeTurn(opts: LlmRunOptions, envelope: Record<string, unknown> | null, sessionId: unknown, cliVersion?: string): void {
  const report = opts.role ? claudeSpendReport(envelope, opts.role, opts.model ?? "", Date.now(), opts.reviewConversation, cliVersion, spendContextOf(opts).context) : null;
  if (report) reportLlmSpend(report);
  const opening = opts.reviewConversation?.capture && report
    ? SpendReportSchema.shape.models.safeParse(report.models).data : undefined;
  finishReviewConversation(opts.reviewConversation, sessionId, opening);
}

// Process-local on purpose. The daemon installs its config-backed resolver after opening
// the database; the separate Foreman worker installs the value it learns over HTTP, so it
// stays a database non-reader. The fallback covers direct use before either process installs
// its resolver and must match the shipped default.
let resolveTransport: () => ClaudeTransport = () => DEFAULT_CLAUDE_TRANSPORT;
let sdkDeps: ClaudeSdkOneShotDeps | undefined;

/**
 * Install this process's per-call Claude transport resolver, returning a restore hook.
 *
 * The optional dependency is the contract-test seam for the routed SDK branch. Production
 * omits it and `runClaudeSdkOneShot` uses the pinned binary and lazy vendor import.
 */
export function configureClaudeRunnerTransport(
  resolver: () => ClaudeTransport,
  deps?: ClaudeSdkOneShotDeps,
): () => void {
  const previous = resolveTransport;
  const previousDeps = sdkDeps;
  resolveTransport = resolver;
  sdkDeps = deps;
  return () => {
    resolveTransport = previous;
    sdkDeps = previousDeps;
  };
}

function reportedFormModel(envelope: Record<string, unknown> | null, requested: string): string {
  const models = envelope?.modelUsage;
  const ids = models && typeof models === "object" ? Object.keys(models) : [];
  return ids.length === 1 && /^[a-zA-Z0-9_.-]{1,128}$/.test(ids[0]!) ? ids[0]! : requested;
}

export const claudeRunner: LlmRunner = {
  id: "claude",
  label: "Claude Code",

  async run(prompt: string, opts: LlmRunOptions = {}): Promise<string> {
    const grant = opts.grant ?? null;
    if (opts.isolated && (grant || opts.reviewConversation || (opts.images && opts.images.length > 0))) {
      throw new Error("claude runner refused isolated call with unsupported options");
    }
    if (grant) {
      const refusal = grantRefusal(claudeRunner.sandbox, grant);
      // Refused BEFORE the spawn, and loudly. A grant this runner would only partly honour
      // must not run at all: a caller that asked for a deny list and silently did not get
      // one cannot tell the difference until something it named leaks into a prompt.
      if (refusal) throw new Error(`claude runner refused the tool grant: ${refusal}`);
    }
    const transport = resolveTransport();
    if (transport === "sdk") {
      const result = await runClaudeSdkOneShot(prompt, opts, sdkDeps);
      finishClaudeTurn(opts, result.envelope, result.envelope.session_id, result.cliVersion);
      return result.text;
    }
    // No grant means no `tools`, no `cwd` and no `settings` - so `runClaudePrint` applies
    // its own defaults: every tool disabled, and the temp dir above. That is the safe
    // shape for every caller that embeds untrusted text, which is all of them but one.
    const { stdout, envelope, cliVersion } = await runClaudePrint(prompt, {
      reviewResumeId: opts.reviewConversation?.resume,
      model: opts.model,
      effort: opts.effort,
      thinking: opts.thinking,
      signal: opts.signal,
      systemPrompt: opts.systemPrompt,
      timeoutMs: opts.timeoutMs,
      schema: opts.schema ? JSON.stringify(opts.schema) : undefined,
      images: opts.images,
      ...(opts.isolated ? { isolated: true } : {}),
      ...(grant
        ? {
          tools: grant.tools.join(","),
          cwd: grant.cwd,
          ...(grant.additionalDirs?.length ? { additionalDirs: grant.additionalDirs } : {}),
          settings: claudeGrantSettings(grant),
        }
        : {}),
    });
    // Read for accounting BEFORE the envelope is discarded below - the usage lives in the
    // wrapper, not the text, so this is the only moment it exists.
    finishClaudeTurn(opts, envelope, envelope?.type === "result" ? envelope.session_id : undefined, cliVersion);
    // A resume's stdout also contains init and assistant events. Only its result is a reply.
    return unwrapEnvelope(opts.reviewConversation?.resume ? "" : stdout, envelope);
  },

  async prepareFormConversation(signal) {
    const transport = resolveTransport();
    const account = await probeFormSubscription("claude", signal);
    if (!account || account === "signed-out") return account;
    return {
      credential: account.credential,
      async run(prompt, { schema, ...options }) {
        const opts: LlmRunOptions = { ...options, schema, role: "voice:form-fill", thinking: "off" };
        if (transport === "sdk") {
          const result = await runClaudeSdkOneShot(prompt, opts, sdkDeps, account);
          finishClaudeTurn(opts, result.envelope, result.envelope.session_id, result.cliVersion);
          return { text: result.text, model: reportedFormModel(result.envelope, options.model) };
        }
        const result = await runClaudePrint(prompt, { ...options, schema: JSON.stringify(schema), thinking: "off" }, account);
        const envelope = result.envelope;
        if (envelope?.type !== "result" || envelope.subtype !== "success" || envelope.is_error === true) {
          throw new Error("Form subscription returned no successful result");
        }
        finishClaudeTurn(opts, envelope, envelope?.session_id, result.cliVersion);
        return {
          text: "structured_output" in envelope ? JSON.stringify(envelope.structured_output) : unwrapEnvelope(result.stdout, envelope),
          model: reportedFormModel(envelope, options.model),
        };
      },
    };
  },

  /**
   * Not implemented, and `null` rather than a throwing stub so the absence is a value the
   * caller can branch on.
   *
   * `claude -p` could do it - `--session-id <uuid>` then `--resume` - and the day it is
   * wanted the key must be one supervised session. Nothing here needs it: every caller
   * today summarises one window of one session and is better off with a clean context.
   */
  runInThread: null,

  /**
   * Claude Code prices its own runs, so this only forwards the figure the envelope carried.
   *
   * No local rate table, deliberately. The CLI bills through whatever account it is logged
   * in as and calculates from rates it knows and this repo does not; a second table here
   * would be a slower-moving copy that disagrees the first time either side changes, and
   * the disagreement would be invisible - two plausible dollar figures. `reported` is the
   * ledger's word for exactly this provenance.
   */
  price(usage) {
    if (usage.reportedCostUsd === null) return null;
    return { costUsd: usage.reportedCostUsd, basis: "reported", pricingVersion: "" };
  },

  /**
   * Provider-validated input shape, and true of BOTH transports - but only because the SDK
   * one is now allowed the turns it takes to keep the promise.
   *
   * It was flatly false for `sdk` while `runClaudeSdkOneShot` capped a schema run at one
   * turn: the run died `error_max_turns` before any validated value existed. The honest fix
   * was the cap, not this declaration. What backs it on each side is different and worth
   * naming - `claude -p --json-schema` validates before printing, while the SDK path is
   * validated by the `StructuredOutput` tool, which Ajv-checks the WHOLE schema even where
   * the provider fell back to non-strict. Both therefore hand back a value of the declared
   * shape or fail loudly; neither ever returns unvalidated prose, because `resultText`
   * refuses to read `result` on a schema run.
   *
   * This is only ever a claim about INPUT shape. Every caller still runs its own Zod parse,
   * which is where transforms and refinements no JSON Schema can express get applied.
   */
  structuredOutput: { guaranteesInputShape: true },

  // Both `sdk` and `print` enforce zero tools, no connectors/MCP, no hooks, no session
  // persistence, and content-free failure errors when `opts.isolated === true`.
  isolatedCallSupported: true,

  sandbox: CLAUDE_SANDBOX,

  /**
   * Every run mints a session id and writes a real transcript, exactly as an interactive
   * session does - the litter `goal/prune.ts` sweeps by age. `.jsonl` only, because the
   * directory is not exclusively ours: a human running `claude` from `$TMPDIR` lands in
   * the same encoded project dir.
   */
  litter: { dir: headlessTranscriptDir, ext: ".jsonl" },

  killLiveRuns() {
    killLiveClaudeRuns();
    killLiveClaudeSdkRuns();
  },
};
