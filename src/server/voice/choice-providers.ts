import { LLM_RUNNER_IDS, type LlmFormConversation, type LlmRunnerId } from "@shared/llm.ts";
import { MODEL_CATALOG, providerModelDefault, type ProviderModelCatalogIds } from "@shared/model.ts";
import {
  VOICE_DECISION_PROVIDER_TIMEOUT_MS, VOICE_KEY_PROVIDERS, type VoiceKeyProvider,
} from "@shared/voice-decide.ts";
import type { VoiceDecisionProvider } from "@shared/voice.ts";
import { locateExecutable } from "../executables/locator.ts";
import { daemonProviderModelIds } from "../harness/model-catalog-service.ts";
import { liveLlmRunnerAvailable } from "../llm/config.ts";
import { FORM_RUN_REPLY_LIMIT, opaqueCredentialGeneration } from "../llm/form-subscription.ts";
import { llmRunner } from "../llm/index.ts";
import type { renderJsonSchema } from "../llm/json-schema.ts";
import { ProviderFailure, providerFailureKind } from "../llm/provider-failure.ts";
import { runStructured } from "../llm/structured.ts";
import { getVoiceConfig } from "./config.ts";
import { decisionKeyFor, decisionKeyRevisions, savedDecisionKeys } from "./decision-key.ts";
import {
  type DecisionChoiceQuestion, type RawVoiceAnswers, DECISION_PROVIDERS, DecisionProviderError, decisionProviderBaseUrl, JEV_MODEL, OPENAI_DECISIONS_MODEL,
} from "./decision-providers.ts";

export interface ChoiceProviderIdentity {
  provider: VoiceKeyProvider | LlmRunnerId;
  model: string;
}

type Preparation = LlmFormConversation | "signed-out" | null;

export interface ChoiceProviderDependencies {
  now(): number;
  decisionSettings(): { preference: VoiceDecisionProvider | null; saved: Partial<Record<VoiceKeyProvider, string>>; env: NodeJS.ProcessEnv };
  fetch?: typeof fetch;
  warm(signal: AbortSignal): Promise<unknown>;
  model(id: LlmRunnerId): string | null;
  prepare(id: LlmRunnerId, signal: AbortSignal): Promise<Preparation>;
}

/** Default fast model for a voice choice provider given the latest discovered provider catalogs. */
export function defaultChoiceProviderModel(
  id: LlmRunnerId,
  providerIds: ProviderModelCatalogIds | undefined = daemonProviderModelIds(),
): string | null {
  if (!liveLlmRunnerAvailable(id) || !llmRunner(id).prepareFormConversation) return null;
  const preferred = providerModelDefault(id, id === "gemini" ? "balanced" : "cheap", providerIds);
  const codexIds = id === "codex" ? providerIds?.codex : undefined;
  if (!codexIds || codexIds.includes(preferred)) return preferred;
  return MODEL_CATALOG.codex.find(model => model.id.endsWith("-luna") && codexIds.includes(model.id))?.id ?? null;
}

const defaults: ChoiceProviderDependencies = {
  now: Date.now,
  decisionSettings() {
    const preference = getVoiceConfig().decisionProvider;
    return { preference, saved: preference === "off" ? {} : savedDecisionKeys() ?? {}, env: process.env };
  },
  async warm(signal) {
    await Promise.allSettled(LLM_RUNNER_IDS.filter(id => liveLlmRunnerAvailable(id) && llmRunner(id).prepareFormConversation)
      .map(id => locateExecutable(id, signal)));
  },
  model(id) {
    return defaultChoiceProviderModel(id);
  },
  async prepare(id, signal) {
    return await llmRunner(id).prepareFormConversation?.(signal) ?? null;
  },
};

const DECISION_MODEL = { openai: OPENAI_DECISIONS_MODEL, jev: JEV_MODEL };
const SUBSCRIPTION_ATTEMPT_MS = 8_000;
const DEFAULT_RESET_MS = 15 * 60_000;
const MAX_HEALTH_RECORDS = 64;

function retryAt(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  return /^\d+(?:\.\d+)?$/.test(value) ? now + Number(value) * 1_000 : Date.parse(value);
}

/** Bound even a provider promise that has not settled yet when the transport receives abort. */
export async function withinChoiceAttempt<T>(
  owner: AbortSignal, ms: number, work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.any([owner, AbortSignal.timeout(Math.max(1, Math.ceil(ms)))]);
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([work(signal), stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function decisionKeys({ preference, saved, env }: ReturnType<ChoiceProviderDependencies["decisionSettings"]>) {
  if (preference === "off") return [];
  const ordered = preference ? [preference] : [
    ...VOICE_KEY_PROVIDERS.filter(provider => Boolean(saved[provider])),
    ...VOICE_KEY_PROVIDERS.filter(provider => !saved[provider]),
  ];
  return ordered.flatMap(provider => {
    const key = decisionKeyFor(provider, saved, env);
    return key ? [{ provider, key, revision: saved[provider] ? decisionKeyRevisions()[provider] : null }] : [];
  });
}

export class VoiceChoiceProviders {
  readonly #deps: ChoiceProviderDependencies;
  readonly #health = new Map<string, { provider: ChoiceProviderIdentity["provider"]; retryAt: number }>();

  constructor(deps: Partial<ChoiceProviderDependencies> = {}) {
    this.#deps = { ...defaults, ...deps };
  }

  warm(signal: AbortSignal): Promise<unknown> {
    return this.#deps.warm(signal);
  }

  #available(key: string): boolean {
    const state = this.#health.get(key);
    if (state && state.retryAt > this.#deps.now()) return false;
    this.#health.delete(key);
    return true;
  }

  #failure(provider: ChoiceProviderIdentity["provider"], key: string, error: unknown): void {
    const now = this.#deps.now();
    const kind = providerFailureKind(error);
    const auth = kind === "authentication" || error instanceof DecisionProviderError && (error.status === 401 || error.status === 403);
    const quota = kind === "token_exhausted" || error instanceof DecisionProviderError && error.status === 429;
    if (!auth && !quota) return;
    const reported = error instanceof DecisionProviderError ? retryAt(error.retryAfter, now)
      : error instanceof ProviderFailure ? error.resetAt : undefined;
    const reset = reported !== undefined && Number.isFinite(reported) && reported >= now
      ? reported : now + DEFAULT_RESET_MS;
    // Concurrent forms and pause checks can fail in either order for one credential.
    const until = auth ? Infinity : Math.max(reset, this.#health.get(key)?.retryAt ?? 0);
    this.#health.delete(key);
    this.#health.set(key, { provider, retryAt: until });
    if (this.#health.size > MAX_HEALTH_RECORDS) this.#health.delete(this.#health.keys().next().value!);
  }

  /** Share credential ordering, health, signed-in runner selection and deadlines with bounded Voice choices. */
  async resolveChoices<T>(request: {
    context: string;
    batch?: { questions: readonly DecisionChoiceQuestion[]; read(answers: RawVoiceAnswers): T | null } | null;
    schema(): ReturnType<typeof renderJsonSchema>;
    systemPrompt: string;
    parse(raw: unknown): T | null;
    allowed?(runner?: LlmRunnerId): boolean;
  }, owner: AbortSignal, deadline: number): Promise<{ value: T; source: ChoiceProviderIdentity } | null> {
    const { context, batch, systemPrompt, allowed } = request;
    const remaining = () => deadline - this.#deps.now();
    if (allowed?.() === false) return null;
    if (batch) {
      for (const { provider, key, revision } of decisionKeys(this.#deps.decisionSettings())) {
        if (owner.aborted || remaining() <= 0 || allowed?.() === false) return null;
        const credential = opaqueCredentialGeneration(JSON.stringify([key, revision, decisionProviderBaseUrl(provider)]));
        const identity = `${provider}:${credential}`;
        if (!this.#available(identity)) continue;
        const budget = Math.min(remaining(), VOICE_DECISION_PROVIDER_TIMEOUT_MS);
        if (budget <= 0) return null;
        try {
          const answers = await withinChoiceAttempt(owner, budget, signal =>
            DECISION_PROVIDERS[provider].askChoices(context, batch.questions, { key, signal, fetch: this.#deps.fetch, rejectRefusals: true }));
          const value = batch.read(answers);
          if (value !== null && !owner.aborted && remaining() > 0) {
            return { value, source: { provider, model: DECISION_MODEL[provider] } };
          }
        } catch (error) {
          if (!owner.aborted) this.#failure(provider, identity, error);
        }
      }
    }

    const schema = request.schema();
    for (const provider of LLM_RUNNER_IDS) {
      if (owner.aborted || remaining() <= 0) return null;
      if (allowed?.(provider) === false) continue;
      const model = this.#deps.model(provider);
      if (!model) continue;
      const budget = Math.min(remaining(), SUBSCRIPTION_ATTEMPT_MS);
      if (budget <= 0) return null;
      let identity: string | undefined;
      try {
        const result = await withinChoiceAttempt(owner, budget, async signal => {
          const prepared = await this.#deps.prepare(provider, signal);
          signal.throwIfAborted();
          if (prepared === "signed-out") {
            for (const [key, state] of this.#health) {
              if (state.provider === provider && state.retryAt === Infinity) this.#health.delete(key);
            }
            return null;
          }
          if (!prepared || allowed?.(provider) === false) return null;
          identity = `${provider}:${prepared.credential}`;
          if (!this.#available(identity)) return null;
          const timeoutMs = Math.min(remaining(), SUBSCRIPTION_ATTEMPT_MS);
          if (timeoutMs <= 0) return null;
          return await prepared.run(context, {
            model, schema, systemPrompt, signal, timeoutMs,
          });
        });
        if (!result || owner.aborted || remaining() <= 0 || Buffer.byteLength(result.text) > FORM_RUN_REPLY_LIMIT) continue;
        const parsed = await runStructured(async () => result.text, "", raw => {
          try { return request.parse(JSON.parse(raw)); }
          catch { return null; }
        }, "Voice choice model", undefined, { maxAttempts: 1 });
        if (parsed.kind === "ok" && !owner.aborted && remaining() > 0) {
          return { value: parsed.value, source: { provider, model: result.model } };
        }
      } catch (error) {
        if (identity && !owner.aborted) this.#failure(provider, identity, error);
      }
    }
    return null;
  }
}

// Form filling and pause checks share credential health and runner policy.
export const voiceChoiceProviders = new VoiceChoiceProviders();
