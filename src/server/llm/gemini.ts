import { killLiveGeminiSdkRuns, runGeminiSdkOneShot, type GeminiGenAiDeps } from "./gemini-sdk.ts";
import { killLiveAgyRuns, runAgyOneShot } from "./gemini-agy.ts";
import { DEFAULT_GEMINI_TRANSPORT, grantRefusal, type GeminiTransport } from "@shared/llm.ts";
import type { LlmRunOptions, LlmRunner, LlmStructuredOutputSpec } from "@shared/llm.ts";
import { GEMINI_PRICE_VERSION, estimateGeminiCostUsd } from "@shared/gemini-pricing.ts";
import { spendContextOf, type LlmSpendModelUsage, type LlmSpendReport } from "@shared/llm-spend.ts";
import { reportLlmSpend, spendReportIsRecordable } from "./spend.ts";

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

function killLiveGeminiRuns(): void {
  killLiveAgyRuns();
  // The SDK transport's in-flight requests are held by abort handle, not by pid.
  killLiveGeminiSdkRuns();
}

/** Report one finished, attributed run. Tokens only; the daemon values them (`price`). */
function reportGeminiSpend(opts: LlmRunOptions, runId: string, models: LlmSpendModelUsage[]): void {
  if (!opts.role || !runId || models.length === 0) return;
  const report: LlmSpendReport = { role: opts.role, runner: "gemini", runId, ts: Date.now(), models, ...spendContextOf(opts) };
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

async function runGemini(prompt: string, opts: LlmRunOptions = {}): Promise<string> {
  refuseUnsupported(opts);
  if (opts.isolated && (opts.grant || opts.reviewConversation || (opts.images && opts.images.length > 0))) {
    throw new Error("gemini runner refused isolated call with unsupported options");
  }
  // Resolved per call so a Settings edit reaches the next run rather than the next restart.
  if (resolveGeminiTransport() === "sdk") {
    // Spend is reported by the SDK call itself, before its blocked and empty-reply checks.
    const result = await runGeminiSdkOneShot(prompt, opts, geminiSdkDeps, (runId, models) =>
      reportGeminiSpend(opts, runId, models));
    return result.text.trim();
  }
  if (opts.isolated) {
    throw new Error("gemini headless agy transport cannot guarantee an isolated tool-free call");
  }
  return runAgyOneShot(withPromptSchema(prompt, opts.schema), opts, (runId, models) => reportGeminiSpend(opts, runId, models));
}

/**
 * The prompt an ACP turn sends when the caller asked for a schema.
 *
 * An ACP prompt has no schema slot, so dropping `schema` here left the model to guess property
 * names the caller's prompt never spelled out: every workflow criterion mapping on this transport
 * came back as valid JSON with the wrong keys. Stating the schema in the prompt does not make the
 * shape a guarantee (`structuredOutput` stays null and the caller's parse retry still applies),
 * but it gives the model the contract the SDK transport enforces.
 */
export function withPromptSchema(prompt: string, schema: Record<string, unknown> | undefined): string {
  if (!schema) return prompt;
  return [
    prompt,
    "Reply with ONLY one JSON object, with no prose and no Markdown fence, that conforms to the following JSON Schema. Use these exact property names and include every required property.",
    JSON.stringify(schema),
  ].join("\n\n");
}

const SDK_STRUCTURED_OUTPUT: LlmStructuredOutputSpec = { guaranteesInputShape: true };

/**
 * Gemini as a provider of the app's offline calls.
 *
 * `headless` (default) runs one prompt through a one-shot `agy acp --disable-telemetry` session
 * on the operator's Antigravity login, in a private `--gemini-dir`, with every permission request
 * refused, no client file system or terminal, and no MCP server (`gemini-agy.ts`). `sdk` makes
 * one stateless `@google/genai` request. Neither can bound a tool grant, so `sandbox` is null and
 * GitHub Inspector grants are refused (`grantRefusal`) rather than approximated in the prompt:
 * agy's refusals are ours to give, but nothing it offers enforces `denyPaths` on the reads it
 * makes without asking.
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
   * only it can promise the reply's shape. An ACP prompt has no schema slot, and claiming a
   * guarantee there would cost callers the JSON re-prompt they still need.
   */
  get structuredOutput(): LlmStructuredOutputSpec | null {
    return resolveGeminiTransport() === "sdk" ? SDK_STRUCTURED_OUTPUT : null;
  },
  get isolatedCallSupported(): boolean {
    return resolveGeminiTransport() === "sdk";
  },
  sandbox: null,
  // Each headless run keeps agy's conversation, transcript and logs in its own private
  // `--gemini-dir`, which is deleted with the run's disposable state home. Nothing piles up.
  litter: null,
  killLiveRuns: killLiveGeminiRuns,
};
