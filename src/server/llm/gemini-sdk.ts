import { randomUUID } from "node:crypto";

import type { LlmRunOptions } from "@shared/llm.ts";
import { normalizeGeminiTokenUsage } from "@shared/gemini-pricing.ts";
import type { LlmSpendModelUsage } from "@shared/llm-spend.ts";
import { executableChildEnv } from "../executables/locator.ts";
import { setAwakeTimeout } from "../host-suspend.ts";
import { liveRun } from "../live-run.ts";
import { validateLlmImages } from "./images.ts";
import { ProviderFailure } from "./provider-failure.ts";

/**
 * One Gemini call made in-process through `@google/genai`, the opt-in `sdk` transport.
 *
 * WHAT THIS IS, unlike Codex's `sdk` transport: a direct model request, not a second way of
 * driving the same CLI. Nothing is spawned, so there is no agent loop, no tool, no
 * `~/.gemini` settings and no chat file - the request carries the prompt, the optional
 * system instruction, the optional schema and the optional images, and nothing else. That is
 * what lets this transport promise what the headless CLI cannot: the provider validates the
 * reply against `responseJsonSchema`, images travel as inline parts, and cancelling aborts
 * the HTTP request directly.
 *
 * WHAT IT NEEDS: an API credential in the daemon's executable environment - `GEMINI_API_KEY`
 * (or `GOOGLE_API_KEY`), or Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI` with a project and
 * location). Mission Control reads it from the environment per call and never stores it.
 * Without one the call is refused before any client is built, with a sentence that says
 * which transport does not need one.
 */

/** The subset of a `generateContent` response this transport reads. */
export interface GeminiGenAiResponse {
  readonly text?: string | undefined;
  readonly usageMetadata?: Record<string, unknown> | undefined;
  readonly responseId?: string | undefined;
  readonly modelVersion?: string | undefined;
  readonly promptFeedback?: { readonly blockReason?: string | undefined } | undefined;
  readonly candidates?: ReadonlyArray<{ readonly finishReason?: string | undefined }> | undefined;
}

/** The request this transport sends. Declared here so a test can assert it field by field. */
export interface GeminiGenAiRequest {
  model: string;
  contents: Array<{ role: "user"; parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> }>;
  config: {
    abortSignal: AbortSignal;
    systemInstruction?: string;
    responseMimeType?: "application/json";
    responseJsonSchema?: Record<string, unknown>;
    thinkingConfig?: { thinkingBudget: number };
  };
}

/** The client surface this transport uses: one stateless `generateContent`. */
export interface GeminiGenAiClient {
  models: { generateContent(request: GeminiGenAiRequest): Promise<GeminiGenAiResponse> };
}

/** How the client authenticates, resolved from the environment and never persisted. */
export type GeminiGenAiAuth =
  | { kind: "api-key"; apiKey: string }
  | { kind: "vertex"; project?: string; location?: string };

export interface GeminiGenAiDeps {
  /** Builds the client. Injected so a test never reaches Google's API. */
  createClient?: (auth: GeminiGenAiAuth) => GeminiGenAiClient | Promise<GeminiGenAiClient>;
  /** The environment credentials are read from. Defaults to the executable environment. */
  env?: () => NodeJS.ProcessEnv;
}

/** What one SDK call reports back to the runner. */
export interface GeminiSdkResult {
  text: string;
  /** The provider's response id, or a fresh UUID when it named none, for spend dedup. */
  runId: string;
  models: LlmSpendModelUsage[];
}

/** The sentence an operator reads when the transport has no credential to use. */
export const GEMINI_SDK_NO_CREDENTIAL =
  "The Gemini SDK transport needs GEMINI_API_KEY (or Vertex AI configuration) in Mission Control's environment. Set one, or switch the Gemini transport to headless to use the Antigravity CLI's own sign-in.";

const DEFAULT_TIMEOUT_MS = Number(process.env.MISSION_GEMINI_TIMEOUT_MS || 120_000);

function truthy(value: string | undefined): boolean {
  return value !== undefined && /^(?:1|true|yes)$/i.test(value.trim());
}

/**
 * The credential the client will use, or null when the environment holds none.
 *
 * The same variables `@google/genai` reads on its own, read here first so a missing one is a
 * clear refusal rather than an SDK error that may echo request details back.
 */
export function geminiGenAiAuth(env: NodeJS.ProcessEnv): GeminiGenAiAuth | null {
  if (truthy(env.GOOGLE_GENAI_USE_VERTEXAI)) {
    return {
      kind: "vertex",
      ...(env.GOOGLE_CLOUD_PROJECT?.trim() ? { project: env.GOOGLE_CLOUD_PROJECT.trim() } : {}),
      ...(env.GOOGLE_CLOUD_LOCATION?.trim() ? { location: env.GOOGLE_CLOUD_LOCATION.trim() } : {}),
    };
  }
  const apiKey = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim();
  return apiKey ? { kind: "api-key", apiKey } : null;
}

/** The real client, loaded on first use so a daemon that never selects `sdk` never pays for it. */
async function createGenAiClient(auth: GeminiGenAiAuth): Promise<GeminiGenAiClient> {
  const { GoogleGenAI } = await import("@google/genai");
  const client = auth.kind === "api-key"
    ? new GoogleGenAI({ apiKey: auth.apiKey })
    : new GoogleGenAI({ vertexai: true, project: auth.project, location: auth.location });
  return client as unknown as GeminiGenAiClient;
}

/**
 * Whether `thinkingBudget: 0` is a request this model accepts.
 *
 * Gemini 2.5 Flash and Flash-Lite can answer without a reasoning pass; 2.5 Pro and the
 * Gemini 3 family reject a zero budget. Asking those for it would turn a latency preference
 * into a failed call, so they keep their default and only the models that can honour "off"
 * are sent it.
 */
export function geminiAcceptsZeroThinking(model: string): boolean {
  return /^gemini-2\.5-flash(?:-lite)?(?:$|-)/.test(model.trim());
}

/**
 * Normalize one response's usage into a spend row, or nothing when it reported none.
 *
 * `promptTokenCount` includes cached tokens and `candidatesTokenCount` excludes thinking, so
 * `normalizeGeminiTokenUsage` (the one shared rule) splits them into the ledger's
 * non-overlapping convention.
 */
function usageRows(response: GeminiGenAiResponse, model: string): LlmSpendModelUsage[] {
  if (!response.usageMetadata) return [];
  const split = normalizeGeminiTokenUsage(response.usageMetadata);
  if (!split) return [];
  return [{ modelId: model, reportedCostUsd: null, ...split }];
}

/**
 * Turn an SDK rejection into a bounded error that cannot echo the prompt.
 *
 * `ApiError` carries an HTTP status and the API's own message, which is a provider
 * diagnostic and is classified. Anything else (a network failure, an abort) stays a local
 * error. `ProviderFailure` bounds and scrubs the text either way.
 */
function geminiSdkError(error: unknown, aborted: boolean): Error {
  if (aborted) return new Error("gemini sdk run aborted");
  if (error && typeof error === "object" && typeof (error as { status?: unknown }).status === "number") {
    const status = (error as { status: number }).status;
    const message = error instanceof Error ? error.message : "";
    const code = status === 401 || status === 403 ? "unauthenticated" : null;
    return new ProviderFailure(`Gemini API ${status}: ${message}`, code);
  }
  return new Error(`gemini sdk request failed: ${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}`);
}

/**
 * Settle `work` or reject the moment `signal` aborts, whichever comes first.
 *
 * The SDK honours `abortSignal` only once its HTTP request exists. On Vertex it first resolves
 * Application Default Credentials (a metadata-server or token exchange), which can stall past
 * the deadline with nothing listening to the signal. The race keeps the budget and the
 * caller's cancel authoritative over the whole call, and a late rejection from the abandoned
 * call is still observed by the handler below, so it never surfaces as an unhandled one.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error("aborted"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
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

/** Every SDK call in flight, by abort handle, so shutdown can cancel them all. */
const liveRuns = new Set<AbortController>();

/** Abort every in-flight SDK call. Wired into the Gemini runner's `killLiveRuns`. */
export function killLiveGeminiSdkRuns(): void {
  for (const controller of liveRuns) controller.abort();
  liveRuns.clear();
}

/**
 * Run one prompt and return the model's text plus what it cost.
 *
 * Rejects on any failure; never resolves with a partial answer. A tool grant is refused
 * outright, because a bare model request has no tools to bound. The runner checks that
 * first, and it is repeated here so this function is safe on its own.
 */
export async function runGeminiSdkOneShot(
  prompt: string,
  opts: LlmRunOptions = {},
  deps: GeminiGenAiDeps = {},
  /**
   * Called once with the response's usage the moment a response exists, BEFORE the blocked and
   * empty-reply checks: a reply Google refused or left empty (a thinking-heavy call that spent
   * its output budget) was still billed, and the headless transport reports it the same way.
   */
  onSpend?: (runId: string, models: LlmSpendModelUsage[]) => void,
): Promise<GeminiSdkResult> {
  if (opts.grant) throw new Error("the gemini SDK transport does not support tool grants");
  if (opts.reviewConversation?.resume) {
    throw new Error("The Gemini SDK transport cannot resume a review conversation");
  }
  opts.signal?.throwIfAborted();
  // Verified before any client exists, so a mismatched image never reaches the provider.
  const images = validateLlmImages(opts.images);
  const auth = geminiGenAiAuth((deps.env ?? (() => executableChildEnv(process.env)))());
  if (!auth) throw new Error(GEMINI_SDK_NO_CREDENTIAL);
  const model = opts.model?.trim();
  if (!model) throw new Error("the gemini SDK transport needs a model id");

  const controller = new AbortController();
  liveRuns.add(controller);
  const onAbort = (): void => controller.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  // Awake time, not wall time (see `host-suspend.ts`).
  let timedOut = false;
  const timer = setAwakeTimeout(() => {
    timedOut = true;
    controller.abort();
  }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    let client: GeminiGenAiClient;
    try {
      client = await untilAborted(Promise.resolve((deps.createClient ?? createGenAiClient)(auth)), controller.signal);
    } catch (error) {
      if (timedOut) throw new Error("gemini sdk run timed out");
      if (controller.signal.aborted) throw new Error("gemini sdk run aborted");
      throw error;
    }
    const request: GeminiGenAiRequest = {
      model,
      contents: [{
        role: "user",
        parts: [
          { text: prompt },
          // Exact verified bytes, in the caller's order, after the text they are evidence for.
          ...images.map((image) => ({ inlineData: { mimeType: image.mimeType, data: image.data.toString("base64") } })),
        ],
      }],
      config: {
        abortSignal: controller.signal,
        ...(opts.systemPrompt !== undefined ? { systemInstruction: opts.systemPrompt } : {}),
        ...(opts.schema ? { responseMimeType: "application/json" as const, responseJsonSchema: opts.schema } : {}),
        ...(opts.thinking === "off" && geminiAcceptsZeroThinking(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      },
    };
    let response: GeminiGenAiResponse;
    liveRun.assertCanStart();
    try {
      response = await untilAborted(client.models.generateContent(request), controller.signal);
    } catch (error) {
      if (timedOut) throw new Error("gemini sdk run timed out");
      if (opts.isolated) {
        if (controller.signal.aborted) throw new Error("gemini sdk run aborted");
        throw new Error("gemini sdk isolated request failed");
      }
      throw geminiSdkError(error, controller.signal.aborted);
    }
    if (timedOut) throw new Error("gemini sdk run timed out");
    controller.signal.throwIfAborted();
    const runId = response.responseId?.trim() || randomUUID();
    // Priced as the id we ASKED for, like the Codex runner: `modelVersion` can name a dated
    // revision the versioned price table does not list, which would land the row unpriced.
    const models = usageRows(response, model);
    onSpend?.(runId, models);
    const blocked = response.promptFeedback?.blockReason;
    // Not a ProviderFailure: those drive capacity retries, and the same prompt is blocked again.
    if (blocked) throw new Error(`Gemini blocked the prompt (${blocked.slice(0, 60)})`);
    // A reply cut off at the output limit is billed but is not an answer: under a schema it is
    // truncated JSON, and as prose it is half a sentence. Refuse it like an empty one.
    if (response.candidates?.[0]?.finishReason === "MAX_TOKENS") {
      throw new Error("gemini sdk reply was truncated at the output token limit");
    }
    const text = response.text ?? "";
    if (!text.trim()) throw new Error("gemini sdk returned no text");
    return { text, runId, models };
  } finally {
    timer.clear();
    opts.signal?.removeEventListener("abort", onAbort);
    liveRuns.delete(controller);
  }
}
