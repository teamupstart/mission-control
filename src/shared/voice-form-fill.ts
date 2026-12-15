import { z } from "zod";
import { MAX_PLAN_DECISIONS_WITH_APPROVAL } from "./protocol.ts";

const FormId = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/).refine(id => !Object.hasOwn(Object.prototype, id));
const ChoiceId = z.string().min(1).max(256);
const Label = z.string().trim().min(1).max(200);
const Version = z.number().int().nonnegative();
const MAX_FIELDS = 16;
// Each decision can expose a choice, Other and a note. The conversation byte limit still applies.
export const MAX_INBOX_FIELDS = 3 * MAX_PLAN_DECISIONS_WITH_APPROVAL;
const MAX_CHOICES = 128;
const Text = z.string().max(8_000);
const unique = (ids: readonly string[]) => new Set(ids).size === ids.length;

const Choice = z.strictObject({ id: ChoiceId, label: Label });
const Choices = z.array(Choice).max(MAX_CHOICES).refine(options => unique(options.map(option => option.id)));
const field = { id: FormId, label: Label, required: z.boolean(), version: Version };

export const VoiceFormFieldSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...field, type: z.literal("text"), value: Text.nullable() }),
  z.strictObject({ ...field, type: z.literal("enum"), value: ChoiceId.nullable(), options: Choices }),
  z.strictObject({
    ...field, type: z.literal("multi"), value: z.array(ChoiceId).max(MAX_CHOICES).refine(unique),
    options: Choices, maxSelected: z.number().int().min(1).max(MAX_CHOICES),
  }),
]);

export const VoiceFormSnapshotSchema = z.strictObject({
  formId: FormId,
  version: Version,
  fields: z.array(VoiceFormFieldSchema).max(MAX_INBOX_FIELDS),
}).refine(snapshot => snapshot.formId === "inbox" || snapshot.fields.length <= MAX_FIELDS)
  .refine(snapshot => unique(snapshot.fields.map(field => field.id)))
  .refine(snapshot => snapshot.fields.every(field => {
    if (field.type === "text") return true;
    const offered = new Set(field.options.map(option => option.id));
    if (field.type === "enum") return field.value === null || offered.has(field.value);
    return field.value.length <= field.maxSelected && field.value.every(id => offered.has(id));
  }));

export const VoiceFormSpeechSchema = z.strictObject({
  sequence: Version,
  revision: Version,
  text: z.string().max(4_000),
});

export const VoiceFormSubmitIntentSchema = z.strictObject({
  wants: z.boolean(),
  confidence: z.number().min(0).max(1),
});

export type VoiceFormSnapshot = z.infer<typeof VoiceFormSnapshotSchema>;
export type VoiceFormSpeech = z.infer<typeof VoiceFormSpeechSchema>;
export type VoiceFormField = z.infer<typeof VoiceFormFieldSchema>;
export type VoiceFormValue = string | string[] | null;
export interface VoiceFormPatch {
  set: Record<string, VoiceFormValue>;
  unsure: string[];
  submitIntent: z.infer<typeof VoiceFormSubmitIntentSchema>;
}

/** Build from the request snapshot, then use again against live choices before applying. */
export function voiceFormPatchSchema(snapshot: VoiceFormSnapshot) {
  const set: Record<string, z.ZodOptional<z.ZodType<VoiceFormValue>>> = {};
  for (const field of snapshot.fields) {
    if (field.type === "text") {
      set[field.id] = Text.nullable().optional();
      continue;
    }
    const ids = field.options.length ? z.enum(field.options.map(option => option.id)) : null;
    if (!ids) {
      set[field.id] = (field.type === "enum" ? z.null() : z.tuple([])).optional();
      continue;
    }
    set[field.id] = field.type === "enum"
      ? ids.nullable().optional()
      : z.array(ids).max(field.maxSelected).refine(unique).optional();
  }
  const ids = snapshot.fields.map(field => field.id);
  return z.strictObject({
    set: z.strictObject(set),
    unsure: ids.length ? z.array(z.enum(ids)).max(ids.length).refine(unique) : z.tuple([]),
    submitIntent: VoiceFormSubmitIntentSchema,
  }).refine(patch => patch.unsure.every(id => !Object.hasOwn(patch.set, id)));
}

export function validateVoiceFormPatch(snapshot: VoiceFormSnapshot, input: unknown): VoiceFormPatch | null {
  const parsed = voiceFormPatchSchema(snapshot).safeParse(input);
  if (!parsed.success) return null;
  const set: VoiceFormPatch["set"] = {};
  for (const field of snapshot.fields) {
    const value = parsed.data.set[field.id];
    if (value === undefined) continue;
    const current = field.value;
    const unchanged = Array.isArray(value) && Array.isArray(current)
      ? value.length === current.length && value.every(id => current.includes(id))
      : value === current;
    if (!unchanged) set[field.id] = value;
  }
  return { ...parsed.data, set };
}
