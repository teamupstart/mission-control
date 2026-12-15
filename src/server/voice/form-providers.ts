import { LLM_RUNNER_IDS, type LlmFormConversation, type LlmRunnerId } from "@shared/llm.ts";
import { MODEL_CATALOG, providerModelDefault } from "@shared/model.ts";
import {
  VOICE_DECISION_PROVIDER_TIMEOUT_MS, VOICE_KEY_PROVIDERS, type VoiceKeyProvider,
} from "@shared/voice-decide.ts";
import type { VoiceDecisionProvider } from "@shared/voice.ts";
import {
  validateVoiceFormPatch, voiceFormPatchSchema, type VoiceFormPatch, type VoiceFormSnapshot,
} from "@shared/voice-form-fill.ts";
import { locateExecutable } from "../executables/locator.ts";
import { codexProviderModelIds } from "../harness/model-catalog-service.ts";
import { liveLlmRunnerAvailable } from "../llm/config.ts";
import { FORM_RUN_REPLY_LIMIT, opaqueCredentialGeneration } from "../llm/form-subscription.ts";
import { llmRunner } from "../llm/index.ts";
import { renderJsonSchema } from "../llm/json-schema.ts";
import { ProviderFailure, providerFailureKind } from "../llm/provider-failure.ts";
import { runStructured } from "../llm/structured.ts";
import { getVoiceConfig } from "./config.ts";
import { decisionKeyFor, decisionKeyRevisions, savedDecisionKeys } from "./decision-key.ts";
import {
  DECISION_PROVIDERS, DecisionProviderError, decisionProviderBaseUrl, JEV_MODEL, OPENAI_DECISIONS_MODEL,
} from "./decision-providers.ts";
import { FORM_INPUT_RULE, formDecisionBatch } from "./form-decisions.ts";
import { dispatchForm } from "@shared/voice-form-targets.ts";

export const FORM_PROMPT = [
  "Help fill the one open form. Reply with exactly one JSON object containing set, unsure and submitIntent.",
  FORM_INPUT_RULE,
  "Use the current field IDs and choice IDs. Return only changed fields. Keep current values unless the speaker clearly changes them.",
  "An uncertain requested change names the field in unsure, never in set. Never invent a value or silently pick a default.",
  "Represent explicit clearing with null for text or a single choice, and an empty array for multiple choices.",
  "Submit intent contains wants (a boolean) and confidence (a number from 0 to 1). Count only a request to submit this form now. Never execute an action.",
].join("\n");

const DISPATCH_SELECTION_PROMPT = [
  "The Dispatch model and effort fields take verbatim spans from the new speech for local lookup.",
  "Return null for a direct request to clear or reset the named override, such as 'clear the model override' or 'reset effort to default'.",
  "When the speaker directs which model to run, return the spoken model name including any version, provider or harness qualifier as one span.",
  "For reasoning effort, return just the spoken level (for example, high, extra high, or default). Use the word default only when spoken.",
  "Use the latest requested selection when the speaker corrects themselves. Leave the other field alone unless they request both.",
  "Keep launch selections and their corrections out of the task description. A model discussed as part of the task is task text.",
  "Do not resolve a model or level yourself. If an explicit request cannot be isolated from the speech, mark its field unsure.",
].join("\n");

export interface FormProviderIdentity {
  provider: VoiceKeyProvider | LlmRunnerId;
  model: string;
}

interface FormRequest {
  snapshot: VoiceFormSnapshot;
  context: string;
  newSpeech: readonly string[];
}

interface FormProviderReply {
  patch: VoiceFormPatch;
  source: FormProviderIdentity;
}

type Preparation = LlmFormConversation | "signed-out" | null;

export interface FormProviderDependencies {
  now(): number;
  decisionSettings(): { preference: VoiceDecisionProvider | null; saved: Partial<Record<VoiceKeyProvider, string>>; env: NodeJS.ProcessEnv };
  fetch?: typeof fetch;
  warm(signal: AbortSignal): Promise<unknown>;
  model(id: LlmRunnerId): string | null;
  prepare(id: LlmRunnerId, signal: AbortSignal): Promise<Preparation>;
}

const defaults: FormProviderDependencies = {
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
    if (!liveLlmRunnerAvailable(id) || !llmRunner(id).prepareFormConversation) return null;
    const preferred = providerModelDefault(id, id === "gemini" ? "balanced" : "cheap");
    const codexIds = id === "codex" ? codexProviderModelIds() : undefined;
    if (!codexIds || codexIds.includes(preferred)) return preferred;
    return MODEL_CATALOG.codex.find(model => model.id.endsWith("-luna") && codexIds.includes(model.id))?.id ?? null;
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
export async function withinFormAttempt<T>(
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

function decisionKeys({ preference, saved, env }: ReturnType<FormProviderDependencies["decisionSettings"]>) {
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

export class VoiceFormProviders {
  readonly #deps: FormProviderDependencies;
  readonly #health = new Map<string, { provider: FormProviderIdentity["provider"]; retryAt: number }>();

  constructor(deps: Partial<FormProviderDependencies> = {}) {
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

  #failure(provider: FormProviderIdentity["provider"], key: string, error: unknown): void {
    const now = this.#deps.now();
    const kind = providerFailureKind(error);
    const auth = kind === "authentication" || error instanceof DecisionProviderError && (error.status === 401 || error.status === 403);
    const quota = kind === "token_exhausted" || error instanceof DecisionProviderError && error.status === 429;
    if (!auth && !quota) return;
    const reported = error instanceof DecisionProviderError ? retryAt(error.retryAfter, now)
      : error instanceof ProviderFailure ? error.resetAt : undefined;
    const reset = reported !== undefined && Number.isFinite(reported) && reported >= now
      ? reported : now + DEFAULT_RESET_MS;
    this.#health.delete(key);
    this.#health.set(key, { provider, retryAt: auth ? Infinity : reset });
    if (this.#health.size > MAX_HEALTH_RECORDS) this.#health.delete(this.#health.keys().next().value!);
  }

  async resolve(request: FormRequest, owner: AbortSignal, deadline: number): Promise<FormProviderReply | null> {
    const { snapshot, context, newSpeech } = request;
    const remaining = () => deadline - this.#deps.now();
    const batch = formDecisionBatch(snapshot, newSpeech);
    if (batch) {
      for (const { provider, key, revision } of decisionKeys(this.#deps.decisionSettings())) {
        if (owner.aborted || remaining() <= 0) return null;
        const credential = opaqueCredentialGeneration(JSON.stringify([key, revision, decisionProviderBaseUrl(provider)]));
        const identity = `${provider}:${credential}`;
        if (!this.#available(identity)) continue;
        const budget = Math.min(remaining(), VOICE_DECISION_PROVIDER_TIMEOUT_MS);
        if (budget <= 0) return null;
        try {
          const answers = await withinFormAttempt(owner, budget, signal =>
            DECISION_PROVIDERS[provider].askChoices(context, batch.questions, { key, signal, fetch: this.#deps.fetch, rejectRefusals: true }));
          const patch = validateVoiceFormPatch(snapshot, batch.patch(answers));
          if (patch && !owner.aborted && remaining() > 0) {
            return { patch, source: { provider, model: DECISION_MODEL[provider] } };
          }
        } catch (error) {
          if (!owner.aborted) this.#failure(provider, identity, error);
        }
      }
    }

    const schema = renderJsonSchema(voiceFormPatchSchema(snapshot));
    for (const provider of LLM_RUNNER_IDS) {
      if (owner.aborted || remaining() <= 0) return null;
      const model = this.#deps.model(provider);
      if (!model) continue;
      const budget = Math.min(remaining(), SUBSCRIPTION_ATTEMPT_MS);
      if (budget <= 0) return null;
      let identity: string | undefined;
      try {
        const result = await withinFormAttempt(owner, budget, async signal => {
          const prepared = await this.#deps.prepare(provider, signal);
          signal.throwIfAborted();
          if (prepared === "signed-out") {
            for (const [key, state] of this.#health) {
              if (state.provider === provider && state.retryAt === Infinity) this.#health.delete(key);
            }
            return null;
          }
          if (!prepared) return null;
          identity = `${provider}:${prepared.credential}`;
          if (!this.#available(identity)) return null;
          const timeoutMs = Math.min(remaining(), SUBSCRIPTION_ATTEMPT_MS);
          if (timeoutMs <= 0) return null;
          return await prepared.run(context, {
            model, schema, systemPrompt: snapshot.formId === dispatchForm.id
              ? `${FORM_PROMPT}\n${DISPATCH_SELECTION_PROMPT}` : FORM_PROMPT, signal, timeoutMs,
          });
        });
        if (!result || owner.aborted || remaining() <= 0 || Buffer.byteLength(result.text) > FORM_RUN_REPLY_LIMIT) continue;
        const parsed = await runStructured(async () => result.text, "", raw => {
          try { return validateVoiceFormPatch(snapshot, JSON.parse(raw)); }
          catch { return null; }
        }, "Form model", undefined, { maxAttempts: 1 });
        if (parsed.kind === "ok" && !owner.aborted && remaining() > 0) {
          return { patch: parsed.value, source: { provider, model: result.model } };
        }
      } catch (error) {
        if (identity && !owner.aborted) this.#failure(provider, identity, error);
      }
    }
    return null;
  }
}
