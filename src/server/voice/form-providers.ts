import {
  validateVoiceFormPatch, voiceFormPatchSchema, type VoiceFormPatch, type VoiceFormSnapshot,
} from "@shared/voice-form-fill.ts";
import { renderJsonSchema } from "../llm/json-schema.ts";
import { VoiceChoiceProviders, type ChoiceProviderIdentity, type ChoiceProviderDependencies } from "./choice-providers.ts";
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
  "The Dispatch model, effort, and work_stream fields take verbatim spans from the new speech for local lookup.",
  "Return null for a direct request to clear or reset the named override, such as 'clear the model override', 'reset effort to default', or 'reset work stream to default'.",
  "When the speaker directs which model to run, return the spoken model name including any version, provider or harness qualifier as one span.",
  "For reasoning effort, return just the spoken level (for example, high, extra high, or default). Use the word default only when spoken.",
  "When the work_stream field is present and the speaker names a work stream to assign the task to, return the spoken work stream name span (or default when explicitly asking for Default). Keep work stream selection out of the task description.",
  "Use the latest requested selection when the speaker corrects themselves. Leave the other fields alone unless requested.",
  "Keep launch selections and their corrections out of the task description. A model or stream discussed as part of the task is task text.",
  "Do not resolve a model, level, or work stream yourself. If an explicit request cannot be isolated from the speech, mark its field unsure.",
].join("\n");

export type FormProviderIdentity = ChoiceProviderIdentity;
export type FormProviderDependencies = ChoiceProviderDependencies;

interface FormRequest {
  snapshot: VoiceFormSnapshot;
  context: string;
  newSpeech: readonly string[];
}

interface FormProviderReply {
  patch: VoiceFormPatch;
  source: FormProviderIdentity;
}

export class VoiceFormProviders {
  readonly #choices: VoiceChoiceProviders;

  constructor(providers: VoiceChoiceProviders | Partial<FormProviderDependencies> = {}) {
    this.#choices = providers instanceof VoiceChoiceProviders ? providers : new VoiceChoiceProviders(providers);
  }

  warm(signal: AbortSignal): Promise<unknown> {
    return this.#choices.warm(signal);
  }

  async resolve(request: FormRequest, owner: AbortSignal, deadline: number): Promise<FormProviderReply | null> {
    const { snapshot, context, newSpeech } = request;
    const batch = formDecisionBatch(snapshot, newSpeech);
    const reply = await this.#choices.resolveChoices({
      context, batch: batch && { questions: batch.questions, read: answers => validateVoiceFormPatch(snapshot, batch.patch(answers)) },
      schema: () => renderJsonSchema(voiceFormPatchSchema(snapshot)),
      systemPrompt: snapshot.formId === dispatchForm.id ? `${FORM_PROMPT}\n${DISPATCH_SELECTION_PROMPT}` : FORM_PROMPT,
      parse: raw => validateVoiceFormPatch(snapshot, raw),
    }, owner, deadline);
    return reply && { patch: reply.value, source: reply.source };
  }
}
